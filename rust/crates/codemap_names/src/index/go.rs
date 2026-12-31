//! What a name means in Go.
//!
//! All files of a package share their names, and nobody writes an import for them. A name
//! of another package stands behind the name of that package, `store.New`, and the parser
//! has written down which files declare it. The variables of functions are left out.

use std::cell::RefCell;
use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::{Binding, Index, Loaded, Symbol};
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

pub(crate) struct Go {
    files: FxHashMap<File, Place>,
    /// The files of each package, in the order of their paths.
    packages: Vec<Vec<File>>,
    declared: FxHashMap<(PackageId, Name), Vec<Declared>>,
    /// Fields and methods, by their type.
    members: FxHashMap<(PackageId, Name, Name), Vec<Declared>>,
    /// The types that a type has without a name for them, as they are written.
    embedded: FxHashMap<(PackageId, Name), Vec<Embedded>>,
    /// `store.New`, with the files that declare it.
    imports: FxHashMap<(File, Name), Vec<Import>>,
    /// Names of packages, and whether the project has them.
    imported_packages: FxHashMap<(File, Name), bool>,
    /// Those of which all files are there.
    whole: RefCell<FxHashSet<PackageId>>,
    loaded: Rc<Loaded>,
}

pub(crate) type PackageId = u32;
/// As it is written in a file.
type Embedded = (File, Rc<str>);

#[derive(Clone, Copy, Debug)]
struct Place {
    package: PackageId,
    folder: u32,
    is_test: bool,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Import {
    /// Nothing for a package of others.
    pub(crate) target: Option<File>,
    pub(crate) name: Name,
    pub(crate) source: Name,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum What {
    Function,
    Method,
    Field,
    Struct,
    Interface,
    /// `type Handlers []Handler`
    Type,
    Value,
}

/// A declaration of a package, or of a type in it.
#[derive(Clone, Debug)]
pub(crate) struct Declared {
    pub(crate) id: i64,
    pub(crate) file: File,
    pub(crate) what: What,
    /// What a function gives, what a field or a variable holds, or what a type is made of.
    pub(crate) typ: Option<Rc<str>>,
}

const PACKAGES: &str = "
    SELECT f.path, coalesce(s.owner_symbol_name, '')
    FROM files f LEFT JOIN scopes s ON s.file_path = f.path AND s.local_id = 0
    WHERE f.language = 'go' ORDER BY f.path";

const SYMBOLS: &str = "
    SELECT s.id, s.file_path, s.name, s.kind, s.parent_name, coalesce(s.return_type, s.value_type)
    FROM files f CROSS JOIN symbols s ON s.file_path = f.path
    WHERE f.language = 'go' AND s.scope_local_id = 0";

const EMBEDDED: &str = "
    SELECT h.child_file_path, h.child_name, coalesce(h.base_qualified_name, h.base_simple_name)
    FROM files f CROSS JOIN type_heritage h ON h.child_file_path = f.path
    WHERE f.language = 'go' AND h.child_scope_local_id = 0 AND h.relation = 'extends'";

const IMPORTS: &str = "
    SELECT s.file_path, s.local_name, s.imported_name, i.resolved_path, s.source
    FROM files f
    CROSS JOIN import_specifiers s ON s.file_path = f.path
    CROSS JOIN imports i ON i.id = s.import_id
    WHERE f.language = 'go'";

impl Go {
    pub(super) fn new(
        db: &Connection,
        texts: &mut Texts,
        loaded: &Rc<Loaded>,
    ) -> rusqlite::Result<Self> {
        let mut files = FxHashMap::default();
        let mut packages: Vec<Vec<File>> = Vec::new();
        let mut known: FxHashMap<(String, String), PackageId> = FxHashMap::default();
        let mut folders: FxHashMap<String, u32> = FxHashMap::default();
        let mut statement = db.prepare_cached(PACKAGES)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let (path, name) = (row.text(0)?, row.text(1)?);
            let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
            let file = texts.file(path);
            let package = *known.entry((folder.to_owned(), name.to_owned())).or_insert_with(|| {
                packages.push(Vec::new());
                codemap_text::count(packages.len() - 1)
            });
            packages[package as usize].push(file);
            let next = codemap_text::count(folders.len());
            let folder = *folders.entry(folder.to_owned()).or_insert(next);
            files.insert(file, Place { package, folder, is_test: path.ends_with("_test.go") });
        }
        Ok(Self {
            files,
            packages,
            declared: FxHashMap::default(),
            members: FxHashMap::default(),
            embedded: FxHashMap::default(),
            imports: FxHashMap::default(),
            imported_packages: FxHashMap::default(),
            whole: RefCell::default(),
            loaded: Rc::clone(loaded),
        })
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
        let is_chosen = files.condition("f.path");
        let mut statement =
            db.prepare_cached(&format!("{SYMBOLS} AND {is_chosen} ORDER BY s.file_path, s.id"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let file = row.file(1, texts)?;
            let Some(&Place { package, .. }) = self.files.get(&file) else { continue };
            let what = match row.text(3)? {
                "function" => What::Function,
                "method" => What::Method,
                "property" => What::Field,
                "struct" => What::Struct,
                "interface" => What::Interface,
                "type" => What::Type,
                _ => What::Value,
            };
            let typ = row.optional_text(5)?.map(Into::into);
            let declared = Declared { id: row.get(0)?, file, what, typ };
            let name = row.name(2, texts)?;
            match row.optional_text(4)? {
                Some(parent) => {
                    let parent = texts.name(parent);
                    self.members.entry((package, parent, name)).or_default().push(declared);
                }
                None => self.declared.entry((package, name)).or_default().push(declared),
            }
        }
        let mut statement =
            db.prepare_cached(&format!("{EMBEDDED} AND {is_chosen} ORDER BY h.id"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let Some(&Place { package, .. }) = self.files.get(&file) else { continue };
            let name = row.name(1, texts)?;
            self.embedded.entry((package, name)).or_default().push((file, row.text(2)?.into()));
        }
        let mut statement =
            db.prepare_cached(&format!("{IMPORTS} AND {is_chosen} ORDER BY s.id"))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let local = row.text(1)?;
            let target = row.optional_file(3, texts)?;
            // `Help` of `import . "x"` has no package in front.
            let package = match local.split_once('.') {
                Some((package, _)) => Some(package),
                None => (row.text(2)? == "*").then_some(local),
            };
            if let Some(package) = package {
                let package = texts.name(package);
                *self.imported_packages.entry((file, package)).or_default() |= target.is_some();
            }
            let import = Import { target, name: row.name(2, texts)?, source: row.name(4, texts)? };
            self.imports.entry((file, row.name(1, texts)?)).or_default().push(import);
        }
        Ok(())
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    pub(crate) fn has(&self, file: File) -> bool {
        self.files.contains_key(&file)
    }

    pub(crate) fn package_of(&self, file: File) -> Option<PackageId> {
        self.files.get(&file).map(|place| place.package)
    }

    /// In one package, or in it and the one of its tests.
    fn are_beside(&self, one: File, other: File) -> bool {
        let folder = |file: File| self.files.get(&file).map(|place| place.folder);
        folder(one) == folder(other)
    }

    /// An answer about a package needs all of its files.
    fn look(&self, package: PackageId) {
        if self.loaded.is_whole || self.whole.borrow().contains(&package) {
            return;
        }
        let files = &self.packages[package as usize];
        for &file in files {
            self.loaded.look(file);
        }
        if files.iter().all(|file| self.loaded.files.borrow().contains(file)) {
            self.whole.borrow_mut().insert(package);
        }
    }

    /// The declarations of a name that `from` can see: those in its own file first, then
    /// in the order of the paths. Only tests see what tests declare.
    fn seen<'a>(&self, from: Option<File>, all: Option<&'a Vec<Declared>>) -> Vec<&'a Declared> {
        let is_test = |file: File| self.files.get(&file).is_some_and(|place| place.is_test);
        let sees_tests = from.is_some_and(is_test);
        let mut seen: Vec<&Declared> =
            all.into_iter().flatten().filter(|one| sees_tests || !is_test(one.file)).collect();
        seen.sort_by_key(|one| (Some(one.file) != from, one.file));
        seen
    }

    /// What the package of a file declares under a name.
    pub(crate) fn declared(&self, file: File, name: Name) -> Vec<&Declared> {
        let Some(package) = self.package_of(file) else { return Vec::new() };
        self.look(package);
        self.seen(Some(file), self.declared.get(&(package, name)))
    }

    /// What `store.New` means in a file. Nothing if no import has it.
    pub(crate) fn imported(&self, file: File, written: Name) -> Option<&[Import]> {
        self.loaded.look(file);
        self.imports.get(&(file, written)).map(Vec::as_slice)
    }

    /// What a name without a package in front can be, if the file has an `import . "x"`.
    pub(crate) fn dot_imported(&self, file: File, name: Name) -> &[Import] {
        let imports = self.imported(file, name).unwrap_or_default();
        // `store` of an `import "x/store"` that the file doesn't use has the same shape.
        if imports.iter().any(|import| import.name != name) { &[] } else { imports }
    }

    /// The declarations that a name without a package in front can mean: those of the own
    /// package, or of one behind an `import . "x"`.
    pub(crate) fn meant(&self, file: File, name: Name) -> Vec<&Declared> {
        let own = self.declared(file, name);
        if !own.is_empty() {
            return own;
        }
        self.dot_imported(file, name).iter().flat_map(|&one| self.behind(file, one)).collect()
    }

    /// The declarations behind an import. Only the tests beside a package also see what
    /// its own tests declare: `export_test.go` of `store` for those of `store_test`.
    pub(crate) fn behind(&self, file: File, import: Import) -> Vec<&Declared> {
        let Some(package) = import.target.and_then(|target| self.package_of(target)) else {
            return Vec::new();
        };
        self.look(package);
        let is_beside = import.target.is_some_and(|target| self.are_beside(file, target));
        self.seen(is_beside.then_some(file), self.declared.get(&(package, import.name)))
    }

    /// Whether the file has a package of this name, and whether it is one of the project.
    pub(crate) fn imported_package(&self, file: File, name: Name) -> Option<bool> {
        self.loaded.look(file);
        self.imported_packages.get(&(file, name)).copied()
    }

    /// The fields and methods of a type with a name. A method can stand in any file of
    /// the package, and there can be one for each system.
    pub(crate) fn members(&self, from: File, typ: (File, Name), name: Name) -> Vec<&Declared> {
        let Some(package) = self.package_of(typ.0) else { return Vec::new() };
        self.look(package);
        self.seen(
            self.are_beside(from, typ.0).then_some(from),
            self.members.get(&(package, typ.1, name)),
        )
    }

    /// The types that it has without a name.
    pub(crate) fn embedded(&self, typ: (File, Name)) -> Vec<Embedded> {
        let Some(package) = self.package_of(typ.0) else { return Vec::new() };
        self.look(package);
        let mut all = self.embedded.get(&(package, typ.1)).cloned().unwrap_or_default();
        // An update may have loaded a later file first.
        all.sort_by_key(|(file, _)| *file);
        all
    }
}

impl Index {
    /// `package` is the one in front of the name, and `written` both: `store.New`.
    pub(crate) fn resolve_go(&self, file: File, name: Name, written: Option<Name>) -> Binding<'_> {
        if let Some(written) = written {
            let Some(imports) = self.go.imported(file, written) else { return Binding::Unresolved };
            let found =
                imports.iter().find_map(|import| self.go.behind(file, *import).first().copied());
            return match found {
                Some(declared) => Binding::Imported(self.symbol_of(declared, name)),
                None if imports.iter().any(|import| import.target.is_some()) => {
                    Binding::Imported(None)
                }
                None => Binding::Outside,
            };
        }
        if let Some(declared) = self.go.meant(file, name).first() {
            return match self.symbol_of(declared, name) {
                Some(symbol) if declared.file == file => Binding::SameFile(symbol),
                symbol => Binding::Imported(symbol),
            };
        }
        if !self.go.dot_imported(file, name).is_empty() {
            return Binding::Outside;
        }
        match self.go.imported_package(file, name) {
            Some(true) => Binding::Imported(None),
            Some(false) => Binding::Outside,
            None => Binding::Unresolved,
        }
    }

    fn symbol_of(&self, declared: &Declared, name: Name) -> Option<&Symbol> {
        self.symbols.named(declared.file, name).iter().find(|symbol| symbol.id == declared.id)
    }
}
