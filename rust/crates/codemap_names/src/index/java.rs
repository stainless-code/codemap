//! What the name of a type means in Java, in the order of the language: a type around the
//! place or in one of its bases, an import, the own package, and `import a.b.*`.

use std::cell::RefCell;
use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::{Binding, Index, Loaded, Symbol};
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

/// Bases of bases. A circle ends here, too.
const MAX_DEPTH: u32 = 10;

pub(crate) struct Java {
    files: FxHashMap<File, Place>,
    types: Vec<Type>,
    /// `a.b.Map.Entry`. Two modules can have the same name.
    by_full: FxHashMap<Rc<str>, Vec<TypeId>>,
    /// `Entry` in `Map`
    by_outer: FxHashMap<(TypeId, Name), TypeId>,
    /// All that stand in another type. Most names aren't among them.
    nested: FxHashSet<Name>,
    /// By the scope of its body.
    by_body: FxHashMap<(File, u32), TypeId>,
    imports: FxHashMap<File, Imports>,
    /// As they are written.
    bases: FxHashMap<TypeId, Vec<Rc<str>>>,
    /// Classes in functions.
    local: FxHashMap<(File, Name), Vec<TypeId>>,
    /// Those that the project declares, by the depth of the question.
    found_bases: RefCell<FoundBases>,
    loaded: Rc<Loaded>,
}

pub(crate) type TypeId = u32;

type FoundBases = FxHashMap<(TypeId, u32), Rc<[TypeId]>>;

struct Place {
    path: Rc<str>,
    package: Rc<str>,
}

pub(crate) struct Type {
    pub(crate) file: File,
    pub(crate) symbol: i64,
    pub(crate) name: Name,
    /// The scope of its body.
    pub(crate) body: u32,
    pub(crate) outer: Option<TypeId>,
    /// The scope that declares it.
    scope: u32,
    /// Nothing for a class in a function, which nobody finds from outside.
    full: Option<Rc<str>>,
}

#[derive(Default)]
struct Imports {
    /// `a.b.Map` by `Map`
    named: FxHashMap<Name, Vec<Rc<str>>>,
    /// `a.b` of `import a.b.*`
    open: Vec<Rc<str>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Found {
    Type(TypeId),
    /// Two `import a.b.*` have it, or a type has one with this name in it that isn't known to
    /// be seen from here. So nobody knows.
    Several,
    /// Of a library, or generated.
    Outside,
}

const FILES: &str = "
    SELECT f.path, coalesce(s.owner_symbol_name, '')
    FROM files f LEFT JOIN scopes s ON s.file_path = f.path AND s.local_id = 0
    WHERE f.language = 'java' ORDER BY f.path";

/// Outer types come before those in them.
const TYPES: &str = "
    SELECT s.file_path, s.name, s.id, s.scope_local_id, s.class_scope_id
    FROM files f CROSS JOIN symbols s ON s.file_path = f.path
    WHERE f.language = 'java' AND s.kind IN ('class', 'interface', 'enum', 'record')
    ORDER BY s.file_path, s.id";

const IMPORTS: &str = "
    SELECT i.file_path, s.local_name, i.source
    FROM files f
    CROSS JOIN imports i ON i.file_path = f.path
    CROSS JOIN import_specifiers s ON s.import_id = i.id
    WHERE f.language = 'java'";

const BASES: &str = "
    SELECT h.child_file_path, h.child_class_scope_id,
           coalesce(h.base_qualified_name, h.base_simple_name)
    FROM files f CROSS JOIN type_heritage h ON h.child_file_path = f.path
    WHERE f.language = 'java'";

impl Java {
    pub(super) fn new(
        db: &Connection,
        texts: &mut Texts,
        loaded: &Rc<Loaded>,
    ) -> rusqlite::Result<Self> {
        let mut java = Self {
            files: FxHashMap::default(),
            types: Vec::new(),
            by_full: FxHashMap::default(),
            by_outer: FxHashMap::default(),
            nested: FxHashSet::default(),
            by_body: FxHashMap::default(),
            imports: FxHashMap::default(),
            bases: FxHashMap::default(),
            local: FxHashMap::default(),
            found_bases: RefCell::default(),
            loaded: Rc::clone(loaded),
        };
        let mut files = db.prepare_cached(FILES)?;
        let mut rows = files.query([])?;
        while let Some(row) = rows.next()? {
            let (path, package) = (row.text(0)?.into(), row.text(1)?.into());
            java.files.insert(row.file(0, texts)?, Place { path, package });
        }
        if java.files.is_empty() {
            return Ok(java);
        }
        let mut parent = db.prepare_cached(
            "SELECT parent_local_id FROM scopes WHERE file_path = ? AND local_id = ?",
        )?;
        let mut types = db.prepare_cached(TYPES)?;
        let mut rows = types.query([])?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let scope: u32 = row.get(3)?;
            let Some(body) = row.get(4)? else { continue };
            let (name, symbol) = (row.name(1, texts)?, row.get(2)?);
            let id = codemap_text::count(java.types.len());
            java.by_body.insert((file, body), id);
            let mut outer = java.by_body.get(&(file, scope)).copied();
            let around = match outer {
                Some(outer) => java.types[outer as usize].full.clone(),
                None if scope == 0 => Some(Rc::clone(&java.files[&file].package)),
                None => {
                    java.local.entry((file, name)).or_default().push(id);
                    let mut around = scope;
                    while outer.is_none() && around != 0 {
                        around = parent.query_row((row.text(0)?, around), |row| {
                            Ok(row.get::<_, Option<u32>>(0)?.unwrap_or(0))
                        })?;
                        outer = java.by_body.get(&(file, around)).copied();
                    }
                    None
                }
            };
            let is_member = outer.is_some_and(|outer| java.types[outer as usize].body == scope);
            if let Some(outer) = outer.filter(|_| is_member) {
                java.by_outer.entry((outer, name)).or_insert(id);
                java.nested.insert(name);
            }
            let full: Option<Rc<str>> = around
                .map(|around| Ok::<_, rusqlite::Error>(join(&around, row.text(1)?).into()))
                .transpose()?;
            if let Some(full) = &full {
                java.by_full.entry(Rc::clone(full)).or_default().push(id);
            }
            java.types.push(Type { file, symbol, name, body, outer, scope, full });
        }
        Ok(java)
    }

    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        if self.files.is_empty() {
            return Ok(());
        }
        self.found_bases.borrow_mut().clear();
        let is_chosen = files.condition("f.path");
        let mut imports = db.prepare_cached(&format!("{IMPORTS} AND {is_chosen} ORDER BY i.id"))?;
        let mut rows = imports.query(files.params())?;
        while let Some(row) = rows.next()? {
            let imports = self.imports.entry(row.file(0, texts)?).or_default();
            let source = row.text(2)?;
            match source.strip_suffix(".*") {
                Some(open) => imports.open.push(open.into()),
                None => imports.named.entry(row.name(1, texts)?).or_default().push(source.into()),
            }
        }
        let mut bases = db.prepare_cached(&format!("{BASES} AND {is_chosen} ORDER BY h.id"))?;
        let mut rows = bases.query(files.params())?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            if let Some(&child) = self.by_body.get(&(file, row.get(1)?)) {
                self.bases.entry(child).or_default().push(row.text(2)?.into());
            }
        }
        Ok(())
    }

    pub(crate) fn has(&self, file: File) -> bool {
        self.files.contains_key(&file)
    }

    pub(crate) fn get(&self, id: TypeId) -> &Type {
        &self.types[id as usize]
    }

    /// Of two modules with the same name, the nearest one is meant.
    fn named(&self, from: File, full: &str) -> Option<TypeId> {
        let types = self.by_full.get(full)?;
        if let [only] = types[..] {
            return Some(only);
        }
        let paths = types.iter().map(|&id| &*self.files[&self.get(id).file].path);
        let nearest = codemap_text::nearest_in_java(&self.files.get(&from)?.path, paths)?;
        types.get(nearest).copied()
    }

    fn find_from(
        &self,
        file: File,
        around: Option<TypeId>,
        written: &str,
        texts: &Texts,
        depth: u32,
    ) -> Found {
        if !written.starts_with(char::is_uppercase) {
            return self.named(file, written).map_or(Found::Outside, Found::Type);
        }
        let mut names = written.split('.');
        let first = names.next().unwrap_or(written);
        let found = self.simple(file, around, first, texts, depth);
        names.fold(found, |found, name| match found {
            Found::Type(outer) => {
                self.nested_in(outer, name, texts, depth).map_or(Found::Outside, Found::Type)
            }
            found => found,
        })
    }

    fn nested_in(&self, outer: TypeId, name: &str, texts: &Texts, depth: u32) -> Option<TypeId> {
        let name = texts.known_name(name).filter(|name| self.nested.contains(name))?;
        self.inside(outer, name, texts, depth)
    }

    /// `Entry` of `Map.Entry`
    pub(crate) fn member_type(&self, outer: TypeId, name: &str, texts: &Texts) -> Option<TypeId> {
        self.nested_in(outer, name, texts, 0)
    }

    /// The type whose body is this scope.
    pub(crate) fn of_body(&self, file: File, body: u32) -> Option<TypeId> {
        self.by_body.get(&(file, body)).copied()
    }

    /// A class in one of the functions around, and what stands behind it: `Local.Inner`.
    fn local(
        &self,
        file: File,
        mut around: impl Iterator<Item = u32>,
        written: &str,
        texts: &Texts,
    ) -> Option<Found> {
        if self.local.is_empty() {
            return None;
        }
        let mut names = written.split('.');
        let known = self.local.get(&(file, texts.known_name(names.next()?)?))?;
        let first = around.find_map(|scope| known.iter().find(|&&id| self.get(id).scope == scope));
        Some(names.fold(Found::Type(*first?), |found, name| match found {
            Found::Type(outer) => {
                self.nested_in(outer, name, texts, 0).map_or(Found::Outside, Found::Type)
            }
            found => found,
        }))
    }

    /// Whose static members a name can be without anything in front of it: of `a.b.Limits`
    /// after `import static a.b.Limits.check` or `import static a.b.Limits.*`. And whether
    /// one of these isn't in the project.
    pub(crate) fn imported_owners(&self, file: File, name: Name) -> (Vec<TypeId>, bool) {
        self.loaded.look(file);
        let Some(imports) = self.imports.get(&file) else { return (Vec::new(), false) };
        let named = imports.named.get(&name).into_iter().flatten();
        let named = named.filter_map(|source| source.rsplit_once('.')).map(|(owner, _)| owner);
        let is_type = |full: &&str| {
            full.rsplit('.').next().is_some_and(|last| last.starts_with(char::is_uppercase))
        };
        let mut sources: Vec<&str> = named.filter(is_type).collect();
        if sources.is_empty() {
            sources = imports.open.iter().map(|open| &**open).filter(is_type).collect();
        }
        let owners: Vec<_> = sources.iter().filter_map(|full| self.named(file, full)).collect();
        let has_outside = owners.len() < sources.len();
        (owners, has_outside)
    }

    fn simple(
        &self,
        file: File,
        mut around: Option<TypeId>,
        name: &str,
        texts: &Texts,
        depth: u32,
    ) -> Found {
        let known = texts.known_name(name);
        let is_nested = known.is_some_and(|name| self.nested.contains(&name));
        while let Some(id) = around {
            let typ = self.get(id);
            if Some(typ.name) == known {
                return Found::Type(id);
            }
            if let Some(name) = known.filter(|_| is_nested)
                && let Some(found) = self.inside(id, name, texts, depth)
            {
                return Found::Type(found);
            }
            around = typ.outer;
        }
        self.loaded.look(file);
        let imports = self.imports.get(&file);
        let imported = known.and_then(|name| imports?.named.get(&name));
        if let Some(sources) = imported {
            // `import static a.b.Limits.Map` can be a method, beside a type of that name.
            let found = sources.iter().find_map(|source| self.named(file, source));
            return found.map_or(Found::Outside, Found::Type);
        }
        let package = self.files.get(&file).map_or("", |place| &*place.package);
        if let Some(found) = self.named(file, &join(package, name)) {
            return Found::Type(found);
        }
        let open = imports.into_iter().flat_map(|imports| &imports.open);
        let mut opened = open.filter_map(|from| self.named(file, &join(from, name)));
        match (opened.next(), opened.next()) {
            // In `new Base() { … }`, it can be a type in `Base`, or in a base of a library.
            (None, _) if is_nested => Found::Several,
            (None, _) => Found::Outside,
            (Some(one), None) => Found::Type(one),
            (Some(one), Some(other)) if one == other => Found::Type(one),
            _ => Found::Several,
        }
    }

    /// A type in another one, or in one of its bases.
    fn inside(&self, outer: TypeId, name: Name, texts: &Texts, depth: u32) -> Option<TypeId> {
        if let Some(&own) = self.by_outer.get(&(outer, name)) {
            return Some(own);
        }
        if depth > MAX_DEPTH {
            return None;
        }
        let bases = self.bases(outer, texts, depth);
        bases.iter().find_map(|&base| self.inside(base, name, texts, depth + 1))
    }

    /// The bases of a type that the project declares.
    fn bases(&self, id: TypeId, texts: &Texts, depth: u32) -> Rc<[TypeId]> {
        if let Some(known) = self.found_bases.borrow().get(&(id, depth)) {
            return Rc::clone(known);
        }
        let typ = self.get(id);
        self.loaded.look(typ.file);
        let written = self.bases.get(&id).into_iter().flatten();
        let bases = written.filter_map(|base| {
            let local = self.local(typ.file, std::iter::once(typ.scope), base, texts);
            let found = local
                .unwrap_or_else(|| self.find_from(typ.file, typ.outer, base, texts, depth + 1));
            match found {
                Found::Type(base) if base != id => Some(base),
                _ => None,
            }
        });
        let bases: Rc<[TypeId]> = bases.collect();
        if !self.loaded.is_missing_any() {
            self.found_bases.borrow_mut().insert((id, depth), Rc::clone(&bases));
        }
        bases
    }
}

impl Index {
    /// The type whose body has this scope in it, the innermost one.
    pub(crate) fn java_type_around(&self, file: File, scope: u32) -> Option<TypeId> {
        let scopes = self.scopes.of(file);
        let mut around = Some(scope);
        while let Some(scope) = around {
            if let Some(&id) = self.java.by_body.get(&(file, scope)) {
                return Some(id);
            }
            around = scopes.parent(scope);
        }
        None
    }

    /// `Map.Entry` or `java.util.Map`, as it is written in a scope.
    pub(crate) fn java_type(&self, file: File, scope: u32, written: &str, texts: &Texts) -> Found {
        let scopes = self.scopes.of(file);
        let around = std::iter::successors(Some(scope), |&scope| scopes.parent(scope));
        self.java.local(file, around, written, texts).unwrap_or_else(|| {
            let around = self.java_type_around(file, scope);
            self.java.find_from(file, around, written, texts, 0)
        })
    }

    pub(crate) fn resolve_java(
        &self,
        file: File,
        scope: u32,
        written: &str,
        texts: &Texts,
    ) -> Binding<'_> {
        match self.java_type(file, scope, written, texts) {
            Found::Type(id) => {
                let symbol = self.symbol_of_java(id);
                match symbol {
                    Some(symbol) if symbol.file == file => Binding::SameFile(symbol),
                    symbol => Binding::Imported(symbol),
                }
            }
            Found::Several => Binding::Unresolved,
            Found::Outside => Binding::Outside,
        }
    }

    pub(crate) fn symbol_of_java(&self, id: TypeId) -> Option<&Symbol> {
        let typ = self.java.get(id);
        self.symbols.named(typ.file, typ.name).iter().find(|symbol| symbol.id == typ.symbol)
    }
}

fn join(outer: &str, name: &str) -> String {
    if outer.is_empty() { name.to_owned() } else { format!("{outer}.{name}") }
}
