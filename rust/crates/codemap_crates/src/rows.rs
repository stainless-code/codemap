//! What the index says about the modules of Rust: which files make a crate, and what
//! each module declares and takes from others.

use std::hash::{Hash, Hasher};

use indexmap::IndexSet;
use rusqlite::{Connection, Row};
use rustc_hash::{FxBuildHasher, FxHashMap, FxHasher};

/// A name or a path, as a number.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub(crate) struct Name(u32);

impl Name {
    /// One that stands nowhere in the project.
    const UNKNOWN: Self = Self(u32::MAX);
}

#[derive(Debug, Default)]
pub(crate) struct Names(IndexSet<Box<str>, FxBuildHasher>);

impl Names {
    pub(crate) fn add(&mut self, text: &str) -> Name {
        let at = self.0.get_index_of(text);
        let at = at.unwrap_or_else(|| self.0.insert_full(text.into()).0);
        Name(u32::try_from(at).expect("no project has so many names"))
    }

    pub(crate) fn find(&self, text: &str) -> Name {
        let at = self.0.get_index_of(text).and_then(|at| u32::try_from(at).ok());
        at.map_or(Name::UNKNOWN, Name)
    }

    pub(crate) fn text(&self, name: Name) -> &str {
        self.0.get_index(name.0 as usize).map_or("", |text| text)
    }
}

/// The file itself, or a module that is written in it, `mod tests { … }`.
#[derive(Debug, Default)]
pub(crate) struct Space {
    pub(crate) file: usize,
    /// Its names from the file on: `inner`, `tests`.
    pub(crate) within: Vec<Name>,
    pub(crate) items: FxHashMap<Name, Vec<Item>>,
    pub(crate) uses: FxHashMap<Name, Vec<Use>>,
    /// `use super::*`
    pub(crate) stars: Vec<Use>,
    /// Modules that are written in it, as spaces of the same file.
    pub(crate) inner: Vec<(Name, usize)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Item {
    /// `symbols.id`
    pub(crate) id: i64,
    pub(crate) kind: Kind,
}

/// What a name can stand for at once: `mod status` beside `fn status`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    Type,
    /// `type Items = Vec<Store>;`
    Alias,
    Trait,
    Value,
    Macro,
}

impl Kind {
    fn of(kind: &str) -> Option<Self> {
        Some(match kind {
            "struct" | "enum" | "union" => Self::Type,
            "type" => Self::Alias,
            "trait" => Self::Trait,
            "function" | "const" | "static" => Self::Value,
            "macro" => Self::Macro,
            _ => return None,
        })
    }
}

/// A field, a function, a constant or a variant.
#[derive(Clone, Copy, Debug)]
pub(crate) struct OfType {
    pub(crate) name: Name,
    /// `symbols.id`
    pub(crate) id: i64,
    pub(crate) is_field: bool,
}

/// `use a::b as c` has the path `a::b` under the name `c`.
#[derive(Clone, Debug)]
pub(crate) struct Use {
    pub(crate) path: Box<[Name]>,
}

/// `mod lines;`
#[derive(Debug)]
pub(crate) struct ModuleLine {
    pub(crate) file: usize,
    /// Its names from the file on, its own last.
    pub(crate) names: Vec<Name>,
    /// `linux.rs` of `#[path = "linux.rs"]`
    pub(crate) path: Option<String>,
    /// Its macros count also in what comes after it.
    pub(crate) has_macro_use: bool,
}

/// A scope of a file.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Scope {
    pub(crate) parent: Option<u32>,
    /// For a module: its space.
    pub(crate) space: Option<usize>,
}

/// `impl Store { … }` or `impl Display for Store { … }`
#[derive(Debug)]
pub(crate) struct Block {
    pub(crate) file: usize,
    /// Of its body, and the one that it stands in.
    pub(crate) scope: u32,
    pub(crate) outer: u32,
    /// `crate::Store`
    pub(crate) owner: Box<[Name]>,
    /// `fmt::Display`
    pub(crate) of_trait: Option<Box<[Name]>>,
}

#[derive(Debug, Default)]
pub(crate) struct Sources {
    pub(crate) names: Names,
    /// `Self`
    pub(crate) own_type: Name,
    /// In the order of their paths.
    pub(crate) files: Vec<String>,
    pub(crate) spaces: Vec<Space>,
    /// By file and number.
    pub(crate) scopes: Vec<Vec<Scope>>,
    /// What a function takes with `use` and declares inside, by its scope.
    pub(crate) uses_in: FxHashMap<(usize, u32), Vec<(Name, Use)>>,
    pub(crate) items_in: FxHashMap<(usize, u32), Vec<(Name, Item)>>,
    pub(crate) lines: Vec<ModuleLine>,
    /// All of the project, with their files.
    pub(crate) macros: FxHashMap<Name, Vec<(usize, Item)>>,
    pub(crate) blocks: Vec<Block>,
    /// `Match` of `type Range = Match;`, by the symbol.
    pub(crate) aliases: FxHashMap<i64, Box<[Name]>>,
    /// Each item with the place that it is declared in.
    pub(crate) place_of: FxHashMap<i64, (usize, u32)>,
    /// The bodies of types and traits, by the symbol.
    pub(crate) bodies: FxHashMap<i64, (usize, u32)>,
    pub(crate) type_of_body: FxHashMap<(usize, u32), Item>,
    /// What stands in the body of a type, a trait or an `impl`.
    pub(crate) members: FxHashMap<(usize, u32), Vec<OfType>>,
    /// `trait Area: Shape`, by the symbol of `Area`.
    pub(crate) above: FxHashMap<i64, Vec<Box<[Name]>>>,
}

const FILES: &str = "SELECT path FROM files WHERE language = 'rust' ORDER BY path";

const SCOPES: &str = "
    SELECT o.file_path, o.parent_local_id, o.kind, o.owner_symbol_name
    FROM files f CROSS JOIN scopes o ON o.file_path = f.path
    WHERE f.language = 'rust' ORDER BY o.file_path, o.local_id";

const MODULE_LINES: &str = "
    SELECT i.file_path, i.source FROM files f CROSS JOIN imports i ON i.file_path = f.path
    WHERE f.language = 'rust' AND i.kind = 'mod' ORDER BY i.file_path, i.id";

const SYMBOLS: &str = "
    SELECT s.file_path, s.scope_local_id, s.id, s.name, s.kind, s.class_scope_id,
           iif(s.kind = 'type', s.signature, NULL)
    FROM files f CROSS JOIN symbols s ON s.file_path = f.path
    WHERE f.language = 'rust' ORDER BY s.file_path, s.id";

const HERITAGE: &str = "
    SELECT h.child_file_path, h.child_class_scope_id, h.relation,
           coalesce(h.base_qualified_name, h.base_simple_name)
    FROM files f CROSS JOIN type_heritage h ON h.child_file_path = f.path
    WHERE f.language = 'rust' ORDER BY h.child_file_path, h.id";

/// With the innermost module or function around each.
const USES: &str = "
    SELECT s.file_path, coalesce((
             SELECT o.local_id FROM scopes o
             WHERE o.file_path = s.file_path AND o.kind IN ('namespace', 'function', 'method', 'block')
               AND i.line_number BETWEEN o.line_start AND o.line_end
             ORDER BY o.line_start DESC, o.local_id DESC LIMIT 1
           ), 0), s.source, s.local_name
    FROM files f
    CROSS JOIN import_specifiers s ON s.file_path = f.path
    CROSS JOIN imports i ON i.id = s.import_id
    WHERE f.language = 'rust' ORDER BY s.file_path, s.id";

impl Sources {
    pub(crate) fn load(db: &Connection) -> rusqlite::Result<Self> {
        let mut found = Self::default();
        let mut files = db.prepare_cached(FILES)?;
        found.files = files.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
        if found.files.is_empty() {
            return Ok(found);
        }
        found.own_type = found.names.add("Self");
        // A path that somebody asks for may have the only one of its kind.
        for word in ["crate", "$crate", "self", "super"] {
            found.names.add(word);
        }
        found.scopes = vec![Vec::new(); found.files.len()];
        for file in 0..found.files.len() {
            found.spaces.push(Space { file, ..Space::default() });
        }
        found.each_row(db, SCOPES, Self::add_scope)?;
        found.each_row(db, MODULE_LINES, Self::add_line)?;
        found.each_row(db, SYMBOLS, Self::add_symbol)?;
        // The rest are those of an `impl`.
        let types = &found.type_of_body;
        found.blocks.retain(|block| !types.contains_key(&(block.file, block.scope)));
        found.each_row(db, HERITAGE, Self::add_base)?;
        found.each_row(db, USES, Self::add_use)?;
        Ok(found)
    }

    fn add_scope(&mut self, file: usize, row: &Row) -> rusqlite::Result<()> {
        let parent: Option<u32> = row.get(1)?;
        let kind = row.get_ref(2)?.as_str()?;
        let owner = row.get_ref(3)?.as_str_or_null()?;
        let scope = count(self.scopes[file].len());
        let mut space = (scope == 0).then_some(file);
        if let ("namespace", Some(name), Some(parent)) = (kind, owner, parent) {
            let name = self.names.add(name);
            let outer = self.scopes[file][parent as usize].space.unwrap_or(file);
            let within = [&*self.spaces[outer].within, &[name]].concat();
            let inner = self.spaces.len();
            space = Some(inner);
            self.spaces[outer].inner.push((name, inner));
            self.spaces.push(Space { file, within, ..Space::default() });
        }
        if let ("class", Some(owner), Some(outer)) = (kind, owner, parent) {
            let owner = owner.split("::").map(|name| self.names.add(name)).collect();
            self.blocks.push(Block { file, scope, outer, owner, of_trait: None });
        }
        self.scopes[file].push(Scope { parent, space });
        Ok(())
    }

    fn add_line(&mut self, file: usize, row: &Row) -> rusqlite::Result<()> {
        let source = row.get_ref(1)?.as_str()?;
        let without = source.strip_prefix("#[macro_use] ");
        let has_macro_use = without.is_some();
        let source = without.unwrap_or(source);
        let (path, names) = match source.strip_prefix("#[path = \"") {
            Some(rest) => {
                let Some((path, names)) = rest.split_once("\"] mod ") else { return Ok(()) };
                (Some(path.to_owned()), names)
            }
            None => (None, source.trim_start_matches("mod ")),
        };
        let names = names.split("::").map(|name| self.names.add(name)).collect();
        self.lines.push(ModuleLine { file, names, path, has_macro_use });
        Ok(())
    }

    fn add_symbol(&mut self, file: usize, row: &Row) -> rusqlite::Result<()> {
        let (scope, id): (u32, i64) = (row.get(1)?, row.get(2)?);
        let name = self.names.add(row.get_ref(3)?.as_str()?);
        let kind = Kind::of(row.get_ref(4)?.as_str()?);
        let body: Option<u32> = row.get(5)?;
        if body == Some(scope) {
            let is_field = row.get_ref(4)?.as_str()? == "property";
            let of_type = OfType { name, id, is_field };
            self.members.entry((file, scope)).or_default().push(of_type);
            return Ok(());
        }
        let Some(kind) = kind else { return Ok(()) };
        let item = Item { id, kind };
        if let Some(path) = row.get_ref(6)?.as_str_or_null()?.and_then(path_of_alias) {
            let path = self.path(path);
            self.aliases.insert(id, path);
            self.place_of.insert(id, (file, scope));
        }
        if let Some(body) = body {
            self.bodies.insert(id, (file, body));
            self.type_of_body.insert((file, body), item);
        }
        match self.scopes[file].get(scope as usize).and_then(|scope| scope.space) {
            Some(space) => {
                self.spaces[space].items.entry(name).or_default().push(item);
                if kind == Kind::Macro {
                    self.macros.entry(name).or_default().push((file, item));
                }
            }
            None => self.items_in.entry((file, scope)).or_default().push((name, item)),
        }
        Ok(())
    }

    fn add_base(&mut self, file: usize, row: &Row) -> rusqlite::Result<()> {
        let scope: u32 = row.get(1)?;
        let base = self.path(row.get_ref(3)?.as_str()?);
        if row.get_ref(2)?.as_str()? == "implements" {
            let place = (file, scope);
            let at = self.blocks.binary_search_by_key(&place, |one| (one.file, one.scope));
            if let Ok(at) = at {
                self.blocks[at].of_trait = Some(base);
            }
        } else if let Some(own) = self.type_of_body.get(&(file, scope)) {
            self.above.entry(own.id).or_default().push(base);
        }
        Ok(())
    }

    fn add_use(&mut self, file: usize, row: &Row) -> rusqlite::Result<()> {
        let scope: u32 = row.get(1)?;
        let local = row.get_ref(3)?.as_str()?;
        let is_star = local == "*";
        let path = row.get_ref(2)?.as_str()?;
        let path = self.path(if is_star { path.trim_end_matches("::*") } else { path });
        let (one, local) = (Use { path }, self.names.add(local));
        match self.scopes[file].get(scope as usize).and_then(|scope| scope.space) {
            Some(space) if is_star => self.spaces[space].stars.push(one),
            Some(space) => self.spaces[space].uses.entry(local).or_default().push(one),
            None => self.uses_in.entry((file, scope)).or_default().push((local, one)),
        }
        Ok(())
    }

    fn path(&mut self, written: &str) -> Box<[Name]> {
        written.split("::").map(|name| self.names.add(name)).collect()
    }

    /// The first column is the file.
    fn each_row(
        &mut self,
        db: &Connection,
        sql: &str,
        read: fn(&mut Self, usize, &Row) -> rusqlite::Result<()>,
    ) -> rusqlite::Result<()> {
        let mut statement = db.prepare_cached(sql)?;
        let mut rows = statement.query([])?;
        // Those of one file follow each other.
        let mut file = 0;
        while let Some(row) = rows.next()? {
            let path = row.get_ref(0)?.as_str()?;
            if self.files[file] != path {
                file = self.file(path).expect("the row has a file");
            }
            read(self, file, row)?;
        }
        Ok(())
    }

    /// Without what stands in functions, which only the file itself can see.
    pub(crate) fn as_text(&self) -> String {
        let mut hash = FxHasher::default();
        for file in &self.files {
            file.hash(&mut hash);
        }
        let mut add = |of: usize, names: &[Name], more: &str| {
            of.hash(&mut hash);
            for name in names {
                self.names.text(*name).hash(&mut hash);
            }
            more.hash(&mut hash);
        };
        for line in &self.lines {
            add(line.file, &line.names, line.path.as_deref().unwrap_or_default());
        }
        for space in &self.spaces {
            add(space.file, &space.within, "module");
            let mut names: Vec<(&str, String)> = Vec::new();
            names.extend(space.items.iter().map(|(name, items)| {
                let kinds: Vec<Kind> = items.iter().map(|item| item.kind).collect();
                (self.names.text(*name), format!("{kinds:?}"))
            }));
            let path = |one: &Use| self.written(&one.path);
            names.extend(
                space
                    .uses
                    .iter()
                    .map(|(name, uses)| (self.names.text(*name), uses.iter().map(path).collect())),
            );
            names.extend(space.stars.iter().map(|one| ("*", path(one))));
            names.sort_unstable();
            for (name, more) in names {
                add(space.file, &[], name);
                add(space.file, &[], &more);
            }
        }
        let mut macros: Vec<(&str, &Vec<(usize, Item)>)> =
            self.macros.iter().map(|(name, all)| (self.names.text(*name), all)).collect();
        macros.sort_unstable_by_key(|(name, _)| *name);
        for (name, all) in macros {
            for (file, _) in all {
                add(*file, &[], name);
            }
        }
        format!("{:016x}", hash.finish())
    }

    fn written(&self, path: &[Name]) -> String {
        path.iter().map(|name| self.names.text(*name)).collect::<Vec<_>>().join("::")
    }

    pub(crate) fn file(&self, path: &str) -> Option<usize> {
        self.files.binary_search_by(|known| (**known).cmp(path)).ok()
    }
}

/// `a::Match` of `type Range<T> = &'static a::Match<T>`
fn path_of_alias(signature: &str) -> Option<&str> {
    let (_, target) = signature.split_once(" = ")?;
    let path = target.trim_start_matches('&').split('<').next()?.trim_ascii();
    let is_path = |byte: u8| byte.is_ascii_alphanumeric() || b"_:".contains(&byte);
    (!path.is_empty() && path.bytes().all(is_path)).then_some(path)
}

pub(crate) fn count(number: usize) -> u32 {
    u32::try_from(number).expect("no file has so many scopes")
}
