use std::collections::VecDeque;
use std::ops::Range;
use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::Loaded;
use super::symbols::Symbol;
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

/// Namespace declarations that TypeScript merges have the same group. It is a
/// number within its file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Group(u32);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Declaration {
    file: File,
    name: Option<Name>,
    line: u32,
    /// Two of them can stand on one line, in different scopes.
    scope: u32,
}

pub(crate) struct Scopes {
    /// Each scope with the one around it, by file and number.
    parents: Vec<(u32, Option<u32>)>,
    of_file: FxHashMap<File, Range<usize>>,
    groups: FxHashMap<(File, u32), Group>,
    groups_by_declaration: FxHashMap<Declaration, Group>,
    loaded: Rc<Loaded>,
}

/// A scope of kind `namespace` with what its symbol says.
struct Namespace {
    declaration: Declaration,
    own_scope: u32,
    is_quoted: bool,
    is_global: bool,
    is_exported: bool,
    depth: usize,
}

struct NamespaceSymbol {
    scope: u32,
    is_quoted: bool,
    is_global: bool,
    is_exported: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Container {
    Scope(u32),
    Group(Group),
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct GroupKey {
    container: Container,
    name: Option<Name>,
    is_quoted: bool,
    is_global: bool,
}

const NAMESPACES: &str = "
    SELECT file_path, name, line_start, scope_local_id, is_exported = 1, signature
    FROM symbols WHERE kind = 'namespace'";

const SCOPES: &str = "
    SELECT file_path, local_id, parent_local_id, kind = 'namespace', owner_symbol_name, line_start
    FROM scopes";

impl Scopes {
    pub(super) fn new(loaded: &Rc<Loaded>) -> Self {
        Self {
            parents: Vec::new(),
            of_file: FxHashMap::default(),
            groups: FxHashMap::default(),
            groups_by_declaration: FxHashMap::default(),
            loaded: Rc::clone(loaded),
        }
    }

    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        let mut symbols = load_namespace_symbols(db, texts, files)?;
        let Self { parents, of_file, .. } = self;
        let mut namespaces: Vec<Namespace> = Vec::new();
        let is_chosen = files.condition("file_path");
        let sql = format!("{SCOPES} WHERE {is_chosen} ORDER BY file_path, local_id");
        let mut statement = db.prepare_cached(&sql)?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let file = row.file(0, texts)?;
            let own_scope = row.get(1)?;
            let parent: Option<u32> = row.get(2)?;
            parents.push((own_scope, parent));
            let range = of_file.entry(file).or_insert(parents.len() - 1..0);
            range.end = parents.len();
            if !row.get::<_, bool>(3)? {
                continue;
            }
            let mut declaration = Declaration {
                file,
                name: row.optional_text(4)?.map(|name| texts.name(name)),
                line: row.get(5)?,
                scope: parent.unwrap_or(0),
            };
            let symbol = take_symbol(&mut symbols, declaration);
            declaration.scope = symbol.as_ref().map_or(declaration.scope, |symbol| symbol.scope);
            namespaces.push(Namespace {
                declaration,
                own_scope,
                is_quoted: symbol.as_ref().is_some_and(|symbol| symbol.is_quoted),
                is_global: symbol.as_ref().is_some_and(|symbol| symbol.is_global),
                is_exported: symbol.is_some_and(|symbol| symbol.is_exported),
                depth: FileScopes(&parents[range.clone()]).depth(own_scope),
            });
        }

        for of_file in namespaces.chunk_by_mut(|a, b| a.declaration.file == b.declaration.file) {
            self.group(of_file);
        }
        Ok(())
    }

    pub(crate) fn of(&self, file: File) -> FileScopes<'_> {
        self.loaded.look(file);
        FileScopes(self.of_file.get(&file).map_or(&[], |range| &self.parents[range.clone()]))
    }

    pub(crate) fn group_of(&self, file: File, scope: u32) -> Option<Group> {
        self.loaded.look(file);
        self.groups.get(&(file, scope)).copied()
    }

    pub(crate) fn group_of_declaration(&self, namespace: &Symbol) -> Option<Group> {
        let &Symbol { file, name, line, scope, .. } = namespace;
        let declaration = Declaration { file, name: Some(name), line, scope };
        self.loaded.look(file);
        self.groups_by_declaration.get(&declaration).copied()
    }

    /// The first exported one that another declaration of the namespace around
    /// `scope` publishes.
    pub(crate) fn merged_member<'a>(
        &self,
        candidates: impl IntoIterator<Item = &'a Symbol>,
        scope: u32,
        matches: impl Fn(&Symbol) -> bool,
    ) -> Option<&'a Symbol> {
        candidates.into_iter().find(|candidate| {
            candidate.is_exported
                && self.group_of(candidate.file, scope).is_some_and(|group| {
                    self.group_of(candidate.file, candidate.scope) == Some(group)
                })
                && matches(candidate)
        })
    }

    /// Parents before children: a deep scope belongs to the group that its
    /// parent already landed in.
    fn group(&mut self, namespaces: &mut [Namespace]) {
        namespaces.sort_by_key(|namespace| (namespace.depth, namespace.own_scope));
        let mut groups: FxHashMap<(GroupKey, bool), Group> = FxHashMap::default();
        for level in namespaces.chunk_by(|a, b| a.depth == b.depth) {
            let keys: Vec<_> = level.iter().map(|namespace| self.keys_of(namespace)).collect();
            // A declaration joins the merged group if it is exported, or if it
            // stands beside an exported one, because those two always merge.
            let published: FxHashSet<_> = level
                .iter()
                .zip(&keys)
                .filter(|(namespace, _)| namespace.is_exported)
                .map(|(namespace, &(merged, _))| (merged, namespace.declaration.scope))
                .collect();
            for (namespace, &(merged, local)) in level.iter().zip(&keys) {
                let key = if published.contains(&(merged, namespace.declaration.scope)) {
                    (merged, false)
                } else {
                    (local, merged != local)
                };
                let next = Group(codemap_text::count(groups.len()));
                let group = *groups.entry(key).or_insert(next);
                self.groups.insert((namespace.declaration.file, namespace.own_scope), group);
                self.groups_by_declaration.insert(namespace.declaration, group);
            }
        }
    }

    /// The key across all declarations of the outer namespace, and the one
    /// within its own.
    fn keys_of(&self, namespace: &Namespace) -> (GroupKey, GroupKey) {
        let &Namespace { declaration, is_quoted, is_global, .. } = namespace;
        let Declaration { file, name, scope, .. } = declaration;
        let key = |container| GroupKey { container, name, is_quoted, is_global };
        let local = key(Container::Scope(scope));
        let merged = self.group_of(file, scope).map_or(local, |group| key(Container::Group(group)));
        (merged, local)
    }
}

/// The scopes of one file.
#[derive(Clone, Copy)]
pub(crate) struct FileScopes<'a>(&'a [(u32, Option<u32>)]);

impl FileScopes<'_> {
    pub(crate) fn parent(self, scope: u32) -> Option<u32> {
        // They are numbered without gaps, unless somebody else wrote the rows.
        let index = match self.0.get(scope as usize) {
            Some(&(number, _)) if number == scope => scope as usize,
            _ => self.0.binary_search_by_key(&scope, |&(number, _)| number).ok()?,
        };
        self.0[index].1
    }

    fn depth(self, scope: u32) -> usize {
        let mut seen = FxHashSet::default();
        let mut next = self.parent(scope);
        while let Some(current) = next
            && seen.insert(current)
        {
            next = self.parent(current);
        }
        seen.len()
    }
}

type NamespaceSymbols = FxHashMap<Declaration, VecDeque<NamespaceSymbol>>;

fn load_namespace_symbols(
    db: &Connection,
    texts: &mut Texts,
    files: &Chosen,
) -> rusqlite::Result<NamespaceSymbols> {
    let mut symbols = NamespaceSymbols::default();
    let is_chosen = files.condition("file_path");
    let mut statement = db.prepare_cached(&format!("{NAMESPACES} AND {is_chosen} ORDER BY id"))?;
    let mut rows = statement.query(files.params())?;
    while let Some(row) = rows.next()? {
        let scope = row.get(3)?;
        let declaration = Declaration {
            file: row.file(0, texts)?,
            name: Some(row.name(1, texts)?),
            line: row.get(2)?,
            scope,
        };
        let signature = row.text(5)?;
        symbols.entry(declaration).or_default().push_back(NamespaceSymbol {
            scope,
            is_quoted: is_quoted_module(signature),
            is_global: is_global_augmentation(signature),
            is_exported: row.get(4)?,
        });
    }
    Ok(symbols)
}

/// The symbol of a scope, each only once. It stands in the scope around it, or
/// at the top of the module.
fn take_symbol(symbols: &mut NamespaceSymbols, at: Declaration) -> Option<NamespaceSymbol> {
    [at.scope, 0].into_iter().find_map(|scope| {
        symbols.get_mut(&Declaration { scope, ..at }).and_then(VecDeque::pop_front)
    })
}

/// `declare module "x"`, where the name is a text.
pub(crate) fn is_quoted_module(signature: &str) -> bool {
    let signature = without_declare(signature);
    signature.starts_with("module \"") || signature.starts_with("module '")
}

pub(crate) fn is_global_augmentation(signature: &str) -> bool {
    without_declare(signature).starts_with("global ")
}

fn without_declare(signature: &str) -> &str {
    signature.strip_prefix("declare ").unwrap_or(signature)
}
