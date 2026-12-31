//! The class or interface behind each `extends` and `implements`.

use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::index::{Binding, Group, Index, Kind, Modules, Need, Symbol, Thing};
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Name, Texts};

const MAX_DEPTH: u32 = 10;

const HERITAGE: &str = "
    SELECT id, child_file_path, child_scope_local_id,
           child_kind = 'class' AND relation = 'extends', base_simple_name, base_qualified_name,
           base_file_path, base_symbol_id, resolution_kind
    FROM type_heritage WHERE base_qualified_name IS NOT '(expression)'
      AND child_file_path NOT IN (SELECT path FROM other_language_files WHERE language NOT IN ('python', 'go', 'java'))
      -- In Go, nobody writes this down: see `implementers.rs`.
      AND NOT (relation = 'implements' AND child_file_path GLOB '*.go')";

const UPDATE: &str = "
    UPDATE type_heritage SET base_file_path = ?, base_symbol_id = ?, resolution_kind = ?
    WHERE id = ?";

/// One `extends` or `implements`.
struct Clause {
    file: File,
    scope: u32,
    space: Space,
    base: Name,
    /// `A` and `[B, C]` of `A.B.C`.
    qualified: Option<(Name, Vec<Name>)>,
    /// `A.B` of it. In Python, `import A.B` makes a module known by that name.
    longer_roots: Vec<Name>,
    /// `A.B.C`
    written: Option<Name>,
    /// What the index says so far.
    stored: (Option<File>, Option<i64>, String),
}

/// `class … extends` takes a value, everything else a type.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Space {
    Value,
    Type,
}

/// How well a declaration answers a clause, the best first.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Fit {
    /// It is only in the space of the clause.
    Exact,
    /// It is in both.
    Both,
    /// It is only in the other one.
    Other,
}

impl Space {
    fn fit(self, kind: Kind) -> Fit {
        match (self, kind) {
            (Self::Type, Kind::Interface | Kind::Type) | (Self::Value, Kind::Class) => Fit::Exact,
            (Self::Type, Kind::Class | Kind::Enum)
            | (Self::Value, Kind::Const | Kind::Let | Kind::Var | Kind::Function | Kind::Enum) => {
                Fit::Both
            }
            _ => Fit::Other,
        }
    }

    /// Whether a declaration without members of its own hides an outer namespace.
    fn hides_namespace(self, kind: Kind) -> bool {
        match self {
            Self::Type => self.fit(kind) == Fit::Both,
            Self::Value => self.fit(kind) != Fit::Other,
        }
    }
}

/// Only these can be a base, or stand in the way of one.
fn is_candidate(symbol: &Symbol) -> bool {
    !matches!(symbol.kind, Kind::Param | Kind::TypeParam | Kind::Member | Kind::Other)
}

#[derive(Clone, Copy, Default)]
struct Base {
    file: Option<File>,
    id: Option<i64>,
    kind: &'static str,
}

impl Base {
    fn same_file(file: File, id: i64) -> Self {
        Self { file: Some(file), id: Some(id), kind: "same-file" }
    }

    fn imported(file: File, id: Option<i64>) -> Self {
        Self { file: Some(file), id, kind: "imported" }
    }

    fn unresolved() -> Self {
        Self { kind: "unresolved", ..Self::default() }
    }

    fn unresolved_qualified(file: Option<File>) -> Self {
        Self { file, id: None, kind: "qualified-unresolved" }
    }
}

/// Those that a file of `chosen` declares, or whose base was in one so far.
pub(crate) fn resolve(
    db: &Connection,
    index: &mut Index,
    texts: &mut Texts,
    chosen: &Chosen,
) -> rusqlite::Result<()> {
    let mut clauses = load_clauses(db, texts, chosen)?;
    let mut update = db.prepare(UPDATE)?;
    while !clauses.is_empty() {
        let mut missing = FxHashSet::default();
        let mut unanswered = Vec::new();
        for (id, clause) in clauses {
            let base = Resolver { index, texts }.base_of(&clause);
            let missed = index.missing();
            if !missed.is_empty() {
                missing.extend(missed);
                unanswered.push((id, clause));
            } else if (base.file, base.id, base.kind)
                != (clause.stored.0, clause.stored.1, &*clause.stored.2)
            {
                update.execute((base.file.map(|file| texts.path(file)), base.id, base.kind, id))?;
            }
        }
        index.add(db, texts, &missing)?;
        clauses = unanswered;
    }
    Ok(())
}

fn load_clauses(
    db: &Connection,
    texts: &mut Texts,
    chosen: &Chosen,
) -> rusqlite::Result<Vec<(i64, Clause)>> {
    let is_child = chosen.condition("child_file_path");
    let is_base = chosen.condition("base_file_path");
    let sql = format!("{HERITAGE} AND ({is_child} OR {is_base}) ORDER BY id");
    let mut statement = db.prepare(&sql)?;
    let mut rows = statement.query(chosen.params())?;
    let mut clauses = Vec::new();
    while let Some(row) = rows.next()? {
        let text = row.optional_text(5)?.unwrap_or_default();
        let longer_roots = text.match_indices('.').skip(1).map(|(end, _)| texts.name(&text[..end]));
        let longer_roots = longer_roots.collect();
        let qualified = row.optional_text(5)?.map(|text| {
            let mut names = text.split('.').map(|name| texts.name(name));
            let root = names.next().expect("`split` returns at least one part");
            (root, names.collect())
        });
        let clause = Clause {
            file: row.file(1, texts)?,
            scope: row.get(2)?,
            space: if row.get(3)? { Space::Value } else { Space::Type },
            base: row.name(4, texts)?,
            qualified,
            longer_roots,
            written: row.optional_text(5)?.map(|text| texts.name(text)),
            stored: (row.optional_file(6, texts)?, row.get(7)?, row.get(8)?),
        };
        clauses.push((row.get(0)?, clause));
    }
    Ok(clauses)
}

enum Root<'a> {
    Found(&'a Symbol),
    /// Something nearer has the name, and it isn't a namespace.
    Hidden,
    Missing,
}

struct Resolver<'a> {
    index: &'a Index,
    texts: &'a Texts,
}

impl Resolver<'_> {
    fn base_of(&self, clause: &Clause) -> Base {
        if self.index.python.has(clause.file) {
            return self.python(clause);
        }
        if self.index.go.has(clause.file) {
            return self.go(clause);
        }
        if self.index.java.has(clause.file) {
            return self.java(clause);
        }
        match &clause.qualified {
            Some((root, members)) => self.qualified(clause, *root, members),
            None => self.simple(clause),
        }
    }

    /// `class A(b.C)`: a class of the module `b`, or one in the class `b`.
    fn python(&self, clause: &Clause) -> Base {
        let &Clause { file, scope, base, .. } = clause;
        let not_found = |provider| match clause.qualified {
            Some(_) => Base::unresolved_qualified(provider),
            None => provider.map_or_else(Base::unresolved, |file| Base::imported(file, None)),
        };
        let (first, rest) = match &clause.qualified {
            Some((root, members)) => (*root, members.as_slice()),
            None => (base, [].as_slice()),
        };
        let longer = clause.longer_roots.iter().enumerate().rev().find_map(|(place, &root)| {
            Some((self.index.python_thing(file, root, scope)?, &rest[place + 1..]))
        });
        let (mut found, rest) = longer.map_or_else(
            || (self.index.python_thing(file, first, scope), rest),
            |(thing, rest)| (Some(thing), rest),
        );
        for &name in rest {
            found = match found {
                Some(Thing::Module(module)) => {
                    let Some(next) = self.index.offered(module, name) else {
                        return not_found(Some(module));
                    };
                    Some(next)
                }
                _ => return not_found(None),
            };
        }
        match found {
            Some(Thing::Symbol(symbol)) if symbol.file == file => Base::same_file(file, symbol.id),
            Some(Thing::Symbol(symbol)) => Base::imported(symbol.file, Some(symbol.id)),
            Some(Thing::Module(module)) => not_found(Some(module)),
            Some(Thing::Outside(..) | Thing::Missing) | None => not_found(None),
        }
    }

    /// `struct { Base; *store.Store }`
    fn go(&self, clause: &Clause) -> Base {
        match self.index.resolve_go(clause.file, clause.base, clause.written) {
            Binding::SameFile(symbol) => Base::same_file(clause.file, symbol.id),
            Binding::Imported(Some(symbol)) => Base::imported(symbol.file, Some(symbol.id)),
            _ if clause.qualified.is_some() => Base::unresolved_qualified(None),
            _ => Base::unresolved(),
        }
    }

    /// `extends Outer.Base`
    fn java(&self, clause: &Clause) -> Base {
        let written = self.texts.name_text(clause.written.unwrap_or(clause.base));
        match self.index.resolve_java(clause.file, clause.scope, written, self.texts) {
            Binding::SameFile(symbol) => Base::same_file(clause.file, symbol.id),
            Binding::Imported(Some(symbol)) => Base::imported(symbol.file, Some(symbol.id)),
            _ if clause.qualified.is_some() => Base::unresolved_qualified(None),
            _ => Base::unresolved(),
        }
    }

    fn simple(&self, clause: &Clause) -> Base {
        let &Clause { file, space, base, .. } = clause;
        let same_file = if base == Name::DEFAULT {
            self.default_of(file, space)
        } else {
            self.around(clause).map(|symbol| symbol.id)
        };
        if let Some(id) = same_file {
            return Base::same_file(file, id);
        }
        let imported = self.imported(clause);
        if let Some(base) = imported
            && base.id.is_some()
        {
            return base;
        }
        self.through_quoted_module(clause).or(imported).unwrap_or_else(Base::unresolved)
    }

    /// `declare module "x" { … }` has the base, or it stands in such a block and
    /// the base in the module that the block adds to.
    fn through_quoted_module(&self, clause: &Clause) -> Option<Base> {
        let &Clause { file, scope, space, base, .. } = clause;
        let need = match space {
            Space::Value => Need::Value,
            Space::Type => Need::Type,
        };
        let symbol = if let Some(import) = self.index.imports.named(file, base) {
            let target = self.index.imports.target_of(file, import);
            target
                .and_then(|it| self.index.behind_export_equals(it, import.imported, need))
                .or_else(|| self.index.declared_for(file, import, need))?
        } else {
            let module = self.index.extended_around(file, Some(scope))?;
            self.index.exported(module, base, need)?.symbol()?
        };
        (space.fit(symbol.kind) != Fit::Other)
            .then_some(Base::imported(symbol.file, Some(symbol.id)))
    }

    fn imported(&self, clause: &Clause) -> Option<Base> {
        let import = self.index.imports.named(clause.file, clause.base)?;
        if import.imported == Name::STAR {
            return None;
        }
        let target = self.index.imports.target_of_source(clause.file, import.source)?;
        let origin = self.origin(target, import.imported);
        let symbol =
            origin.and_then(|(file, name)| Some((file, self.published(file, name, clause.space)?)));
        match symbol {
            Some((file, id)) => Some(Base::imported(file, Some(id))),
            None => Some(Base::imported(self.explicit_provider(target, import.imported)?, None)),
        }
    }

    fn origin(&self, file: File, name: Name) -> Option<(File, Name)> {
        self.index.exports.origin(file, name, Modules::Known)
    }

    /// The file that a chain of named re-exports leads to. Nothing if a star is
    /// involved: recipes look the name up in the recorded file, and could find
    /// a declaration that isn't exported.
    fn explicit_provider(&self, start: File, start_name: Name) -> Option<File> {
        let exports = &self.index.exports;
        if exports.local(start, start_name).is_none()
            && exports.re_export(start, start_name).is_none()
        {
            return None;
        }
        let mut place = (start, start_name);
        let mut visited = FxHashSet::default();
        for _ in 0..MAX_DEPTH {
            if !visited.insert(place) {
                return Some(start);
            }
            let (file, name) = place;
            if exports.local(file, name).is_some() {
                return Some(file);
            }
            let Some(next) = exports.re_export(file, name) else {
                return (!exports.has_stars(file)).then_some(file);
            };
            if next.is_module {
                return None;
            }
            let Some(target) = next.file else { return Some(start) };
            place = (target, next.name);
        }
        Some(start)
    }

    fn default_of(&self, file: File, space: Space) -> Option<i64> {
        let defaults = self.index.symbols.defaults(file);
        let has_top = defaults.iter().any(|symbol| symbol.scope == 0);
        let candidates = defaults.iter().filter(|symbol| symbol.scope == 0 || !has_top);
        let best = candidates.min_by_key(|symbol| space.fit(symbol.kind))?;
        (space.fit(best.kind) != Fit::Other).then_some(best.id)
    }

    fn published(&self, file: File, name: Name, space: Space) -> Option<i64> {
        if name == Name::DEFAULT {
            return self.default_of(file, space);
        }
        let candidates = self.candidates(file, name);
        best_at_top(&candidates, space).map(|symbol| symbol.id)
    }

    /// All declarations of a name in the order of the file.
    fn candidates(&self, file: File, name: Name) -> Vec<&Symbol> {
        let declared = self.index.symbols.declared(file, name);
        let mut candidates: Vec<_> =
            declared.iter().filter(|symbol| is_candidate(symbol)).collect();
        candidates.sort_unstable_by_key(|symbol| (symbol.is_global(), symbol.id));
        candidates
    }

    fn around(&self, clause: &Clause) -> Option<&Symbol> {
        let space = clause.space;
        let candidates = self.candidates(clause.file, clause.base);
        if candidates.is_empty() {
            return None;
        }
        for scope in self.scopes_around(clause.file, clause.scope) {
            let here = |fit| {
                candidates
                    .iter()
                    .copied()
                    .find(move |symbol| symbol.scope == scope && space.fit(symbol.kind) == fit)
            };
            let merged =
                |fit| self.merged(&candidates, scope, |symbol| space.fit(symbol.kind) == fit);
            let found = here(Fit::Exact)
                .or_else(|| here(Fit::Both))
                .or_else(|| merged(Fit::Exact))
                .or_else(|| merged(Fit::Both));
            if found.is_some() {
                return found;
            }
        }
        // A value clause names a lone type of that name: `extends Mammal` where
        // `Mammal` is an interface. A type clause never names a lone value.
        best_at_top(&candidates, space).or_else(|| {
            let other = |symbol: &&Symbol| symbol.scope == 0 && symbol.kind != Kind::Namespace;
            (space == Space::Value).then(|| candidates.iter().copied().find(other)).flatten()
        })
    }

    /// From the inside out, up to the module.
    fn scopes_around(&self, file: File, start: u32) -> impl Iterator<Item = u32> {
        let scopes = self.index.scopes.of(file);
        let mut seen = FxHashSet::default();
        std::iter::successors(
            Some(start),
            move |&scope| {
                if scope == 0 { None } else { scopes.parent(scope) }
            },
        )
        .take_while(move |&scope| seen.insert(scope))
    }

    fn merged<'a>(
        &self,
        candidates: &[&'a Symbol],
        scope: u32,
        matches: impl Fn(&Symbol) -> bool,
    ) -> Option<&'a Symbol> {
        self.index.scopes.merged_member(candidates.iter().copied(), scope, matches)
    }

    fn qualified(&self, clause: &Clause, root: Name, members: &[Name]) -> Base {
        let &Clause { file, space, .. } = clause;
        match self.namespace_around(clause, root) {
            Root::Hidden => Base::unresolved_qualified(None),
            Root::Found(namespace) => match self.member_of(namespace, members, space) {
                Some(id) => Base::same_file(file, id),
                None => Base::unresolved_qualified(None),
            },
            Root::Missing => self.imported_qualified(clause, root, members),
        }
    }

    fn imported_qualified(&self, clause: &Clause, root: Name, members: &[Name]) -> Base {
        let &Clause { file, space, .. } = clause;
        let imports = &self.index.imports;
        let Some(import) = imports.named(file, root) else {
            return Base::unresolved_qualified(None);
        };
        let Some(target) = imports.target_of_source(file, import.source) else {
            return Base::unresolved_qualified(None);
        };
        let mut origin = if import.imported == Name::STAR {
            (target, Name::STAR)
        } else if let Some(origin) = self.origin(target, import.imported) {
            origin
        } else {
            let provider = self.explicit_provider(target, import.imported);
            return Base::unresolved_qualified(Some(provider.unwrap_or(target)));
        };
        // Each step into a module takes one name.
        let mut members = members;
        while origin.1 == Name::STAR {
            let module = origin.0;
            let next = members.split_first().and_then(|(&name, rest)| {
                members = rest;
                self.origin(module, name)
            });
            match next {
                Some(next) => origin = next,
                None => return Base::unresolved_qualified(Some(module)),
            }
        }
        let (provider, name) = origin;
        if members.is_empty() {
            return match self.published(provider, name, space) {
                Some(id) => Base::imported(provider, Some(id)),
                None => Base::unresolved_qualified(Some(provider)),
            };
        }
        let base = self
            .published_namespace(provider, name)
            .and_then(|namespace| self.member_of(namespace, members, space));
        match base {
            Some(id) => Base::imported(provider, Some(id)),
            None => Base::unresolved_qualified(Some(provider)),
        }
    }

    fn namespace_around(&self, clause: &Clause, name: Name) -> Root<'_> {
        let &Clause { file, space, .. } = clause;
        let declarations = self.candidates(file, name);
        if declarations.is_empty() {
            return Root::Missing;
        }
        for scope in self.scopes_around(file, clause.scope) {
            if let Some(namespace) = self.namespace_at(&declarations, scope) {
                return Root::Found(namespace);
            }
            let hides = |symbol: &Symbol| space.hides_namespace(symbol.kind);
            if declarations.iter().any(|symbol| symbol.scope == scope && hides(symbol))
                || self.merged(&declarations, scope, hides).is_some()
            {
                return Root::Hidden;
            }
        }
        Root::Missing
    }

    /// The namespace in or around a scope, a global augmentation last.
    fn namespace_at<'a>(&self, declarations: &[&'a Symbol], scope: u32) -> Option<&'a Symbol> {
        let namespaces: Vec<_> =
            declarations.iter().copied().filter(|symbol| symbol.kind == Kind::Namespace).collect();
        let here = |symbol: &&Symbol| symbol.scope == scope;
        let mut own = namespaces.iter().copied().filter(here);
        own.clone()
            .find(|symbol| !symbol.is_global())
            .or_else(|| own.next())
            .or_else(|| self.merged(&namespaces, scope, |symbol| !symbol.is_global()))
            .or_else(|| self.merged(&namespaces, scope, |_| true))
    }

    fn published_namespace(&self, file: File, name: Name) -> Option<&Symbol> {
        let declarations = self.candidates(file, name);
        let namespace = self.namespace_at(&declarations, 0)?;
        let is_published = self.index.exports.local(file, name) != Some(name)
            || self.is_exported(&declarations, namespace);
        is_published.then_some(namespace)
    }

    /// Whether any declaration of the namespace is exported.
    fn is_exported(&self, declarations: &[&Symbol], namespace: &Symbol) -> bool {
        let group_of = |symbol| self.index.scopes.group_of_declaration(symbol);
        let group = group_of(namespace);
        declarations.iter().any(|&symbol| {
            symbol.kind == Kind::Namespace
                && symbol.is_exported
                && match (group, group_of(symbol)) {
                    (Some(group), Some(other)) => group == other,
                    // Its scope is missing in the index.
                    _ => symbol.scope == namespace.scope,
                }
        })
    }

    fn member_of(&self, namespace: &Symbol, members: &[Name], space: Space) -> Option<i64> {
        let (&base, path) = members.split_last()?;
        let mut group = self.index.scopes.group_of_declaration(namespace)?;
        let file = namespace.file;
        for &name in path {
            let inner =
                self.group_member(file, group, name, |symbol| symbol.kind == Kind::Namespace)?;
            group = self.index.scopes.group_of_declaration(inner)?;
        }
        [Fit::Exact, Fit::Both].into_iter().find_map(|fit| {
            let member =
                self.group_member(file, group, base, |symbol| space.fit(symbol.kind) == fit);
            member.map(|symbol| symbol.id)
        })
    }

    fn group_member(
        &self,
        file: File,
        group: Group,
        name: Name,
        matches: impl Fn(&Symbol) -> bool,
    ) -> Option<&Symbol> {
        self.candidates(file, name).into_iter().find(|symbol| {
            symbol.is_exported
                && self.index.scopes.group_of(file, symbol.scope) == Some(group)
                && matches(symbol)
        })
    }
}

fn best_at_top<'a>(candidates: &[&'a Symbol], space: Space) -> Option<&'a Symbol> {
    let top = candidates.iter().copied().filter(|symbol| symbol.scope == 0);
    // `min_by_key` returns the first of equals.
    let rank = |symbol: &&Symbol| {
        let fit = space.fit(symbol.kind);
        (fit == Fit::Other, symbol.is_global(), fit)
    };
    let best = top.min_by_key(rank)?;
    (space.fit(best.kind) != Fit::Other).then_some(best)
}
