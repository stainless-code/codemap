//! What other files see of a file. If an edit changes nothing of it, only the
//! file itself has to be linked again.

use codemap_db::rows::{Rows, Table};
use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

use crate::calls::{is_private_name, is_static};
use crate::index::{is_global_augmentation, is_quoted_module};
use crate::sql::Columns;

/// The group of what counts for the whole project: `declare global`, and the
/// rest of a file that has it.
const AMBIENT: &str = "";

/// The names that a change can be seen by.
#[derive(Debug)]
pub(crate) enum Names {
    All,
    These(FxHashSet<String>),
}

/// How a file looks to others after an edit.
#[derive(Debug)]
pub(crate) struct FileChange {
    pub(crate) path: String,
    pub(crate) names: Names,
    /// Names at the top of a file in Go. The other files of its package have them, too,
    /// so nothing else here counts for them but `are_types_changed`.
    pub(crate) of_package: Option<FxHashSet<String>>,
    /// Exports that come from somewhere else now, are new, or are gone.
    pub(crate) moved: FxHashSet<String>,
    /// Exports that weren't there before, or that led to no declaration.
    pub(crate) new: FxHashSet<String>,
    /// Types that a call can go through, also in a file that doesn't name them.
    pub(crate) are_types_changed: bool,
    /// Exports with another type. Without any other change of the types, nobody
    /// comes to them who doesn't name them.
    pub(crate) retyped: FxHashSet<String>,
    /// The moved ones, and those that were a type and are a value now, or the
    /// other way around.
    pub(crate) moved_or_retyped: FxHashSet<String>,
}

/// A file before the edit.
pub(crate) struct Before {
    path: String,
    surface: Surface,
    links: Links,
    types: FxHashSet<String>,
}

/// A file whose rows are about to be replaced.
pub(crate) struct Replacement {
    before: Before,
    types_now: FxHashSet<String>,
    changed_groups: FxHashSet<String>,
    /// Those at the top of the file, by name.
    changed_at_top: FxHashSet<String>,
    /// Before or after, whether they have changed or not.
    namespaces: FxHashSet<String>,
    /// For each new symbol the id that it keeps, if others see no difference.
    pub(crate) kept: Vec<Option<i64>>,
}

#[expect(clippy::struct_excessive_bools, reason = "all that others can see of it")]
struct Symbol {
    id: i64,
    name: String,
    kind: String,
    /// The type of a method or a field that stands beside its type, as in Go.
    beside: Option<String>,
    is_exported: bool,
    is_default_export: bool,
    scope: i64,
    class_scope: Option<i64>,
    has_body: bool,
    /// Of an enum, its members.
    value: Option<String>,
    /// JSON
    value_type: Option<String>,
    is_private: bool,
    is_static: bool,
    is_global: bool,
    is_quoted: bool,
}

struct Scope {
    id: i64,
    parent: Option<i64>,
    kind: String,
    owner: Option<String>,
}

struct Base {
    child: String,
    child_kind: String,
    scope: i64,
    relation: String,
    simple_name: String,
    qualified_name: Option<String>,
}

struct Declarations {
    symbols: Vec<Symbol>,
    scopes: Vec<Scope>,
    bases: Vec<Base>,
    /// Of a file in Go. Nothing for the other languages.
    package: Option<String>,
}

/// All of a declaration that others can see, without its lines.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Shape {
    Symbol {
        place: String,
        name: String,
        kind: String,
        flags: [bool; 7],
        value_type: Option<String>,
        value: Option<String>,
    },
    Base {
        place: String,
        names: [String; 4],
        qualified_name: Option<String>,
    },
}

#[derive(Default)]
struct Group {
    shapes: Vec<Shape>,
    is_namespace: bool,
}

/// All declarations with one name in one place.
struct Declared {
    top: String,
    shapes: Vec<Shape>,
    /// Their numbers among the symbols of the file.
    members: Vec<usize>,
}

struct Surface {
    /// By the name at the top of the file that they belong to.
    groups: FxHashMap<String, Group>,
    /// By place and name.
    declared: IndexMap<(String, String), Declared>,
    /// Names that others may come to through a type or a base in this file.
    mentioned: FxHashSet<String>,
    /// Names with `export`.
    exported: FxHashSet<String>,
    ids: Vec<i64>,
}

const SYMBOLS: &str = "
    SELECT id, name, kind, signature, is_exported, is_default_export, scope_local_id,
           class_scope_id, body_line_count, IIF(kind = 'enum', members, value), value_type,
           name_column_end - name_column_start, parent_name, return_type
    FROM symbols WHERE file_path = ? ORDER BY id";
const SCOPES: &str = "
    SELECT local_id, parent_local_id, kind, owner_symbol_name
    FROM scopes WHERE file_path = ? ORDER BY local_id";
const BASES: &str = "
    SELECT child_name, child_kind, child_scope_local_id, relation, base_simple_name,
           base_qualified_name
    FROM type_heritage
    WHERE child_file_path = ?1
      -- In Go nobody writes that a type implements an interface.
      AND NOT (relation = 'implements' AND child_file_path GLOB '*.go')
    ORDER BY id";

impl Symbol {
    fn new(
        id: i64,
        [name, kind, signature]: [&str; 3],
        [is_exported, is_default_export]: [bool; 2],
        [scope, name_columns]: [i64; 2],
    ) -> Self {
        Self {
            id,
            name: name.to_owned(),
            beside: None,
            is_exported,
            is_default_export,
            scope,
            class_scope: None,
            has_body: false,
            value: None,
            value_type: None,
            is_private: is_private_name(name, name_columns),
            is_static: is_static(signature),
            is_global: is_global_augmentation(signature),
            is_quoted: kind == "namespace" && is_quoted_module(signature),
            kind: kind.to_owned(),
        }
    }

    fn is_container(&self) -> bool {
        matches!(&*self.kind, "class" | "interface")
    }
}

impl Declarations {
    fn stored(db: &Connection, path: &str) -> rusqlite::Result<Self> {
        let is_go = is_go(path);
        let symbols = db
            .prepare_cached(SYMBOLS)?
            .query_map([path], |row| {
                let texts = [row.text(1)?, row.text(2)?, row.text(3)?];
                let numbers = [row.get(6)?, row.get(11)?];
                let value_type = row.get(10)?;
                Ok(Symbol {
                    beside: if is_go { row.get(12)? } else { None },
                    class_scope: row.get(7)?,
                    has_body: row.get::<_, Option<i64>>(8)?.is_some(),
                    value: row.get(9)?,
                    value_type: if is_go { row.get(13)? } else { None }.or(value_type),
                    ..Symbol::new(row.get(0)?, texts, [row.get(4)?, row.get(5)?], numbers)
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let scopes: Vec<Scope> = db
            .prepare_cached(SCOPES)?
            .query_map([path], |row| {
                Ok(Scope {
                    id: row.get(0)?,
                    parent: row.get(1)?,
                    kind: row.get(2)?,
                    owner: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let bases = db
            .prepare_cached(BASES)?
            .query_map([path], |row| {
                Ok(Base {
                    child: row.get(0)?,
                    child_kind: row.get(1)?,
                    scope: row.get(2)?,
                    relation: row.get(3)?,
                    simple_name: row.get(4)?,
                    qualified_name: row.get(5)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Self { package: package_of(path, &scopes), symbols, scopes, bases })
    }

    /// Of rows that aren't stored yet.
    fn new(path: &str, rows: &Rows) -> Self {
        let is_go = is_go(path);
        let symbols = rows
            .read(
                Table::Symbols,
                [
                    "name",
                    "kind",
                    "signature",
                    "is_exported",
                    "is_default_export",
                    "scope_local_id",
                    "class_scope_id",
                    "body_line_count",
                    "value",
                    "value_type",
                    "name_column_start",
                    "name_column_end",
                    "members",
                    "parent_name",
                    "return_type",
                ],
            )
            .map(|row| {
                let text = |place: usize| row[place].text();
                let number = |place: usize| row[place].number().unwrap_or(0);
                let texts = [0, 1, 2].map(|place| text(place).unwrap_or_default());
                let flags = [number(3) != 0, number(4) != 0];
                let value = if text(1) == Some("enum") { text(12) } else { text(8) };
                Symbol {
                    class_scope: row[6].number(),
                    has_body: row[7].number().is_some(),
                    value: value.map(str::to_owned),
                    beside: text(13).filter(|_| is_go).map(str::to_owned),
                    value_type: text(14).filter(|_| is_go).or_else(|| text(9)).map(str::to_owned),
                    ..Symbol::new(0, texts, flags, [number(5), number(11) - number(10)])
                }
            })
            .collect();
        let owned = |text: Option<&str>| text.unwrap_or_default().to_owned();
        let mut scopes: Vec<Scope> = rows
            .read(Table::Scopes, ["local_id", "parent_local_id", "kind", "owner_symbol_name"])
            .map(|[id, parent, kind, owner]| Scope {
                id: id.number().unwrap_or(0),
                parent: parent.number(),
                kind: owned(kind.text()),
                owner: owner.text().map(str::to_owned),
            })
            .collect();
        scopes.sort_by_key(|scope| scope.id);
        let bases = rows
            .read(
                Table::TypeHeritage,
                [
                    "child_name",
                    "child_kind",
                    "child_scope_local_id",
                    "relation",
                    "base_simple_name",
                    "base_qualified_name",
                ],
            )
            .map(|[child, child_kind, scope, relation, simple_name, qualified_name]| Base {
                child: owned(child.text()),
                child_kind: owned(child_kind.text()),
                scope: scope.number().unwrap_or(0),
                relation: owned(relation.text()),
                simple_name: owned(simple_name.text()),
                qualified_name: qualified_name.text().map(str::to_owned),
            })
            .collect();
        Self { package: package_of(path, &scopes), symbols, scopes, bases }
    }

    /// Those at the top that are only types.
    fn types(&self) -> FxHashSet<String> {
        let at_top = || self.symbols.iter().filter(|symbol| symbol.scope == 0);
        let is_type = |symbol: &&Symbol| matches!(&*symbol.kind, "interface" | "type");
        let values: FxHashSet<&str> =
            at_top().filter(|symbol| !is_type(symbol)).map(|symbol| &*symbol.name).collect();
        at_top()
            .filter(is_type)
            .filter(|symbol| !values.contains(&*symbol.name))
            .map(|symbol| symbol.name.clone())
            .collect()
    }
}

/// Where the names in the scopes of a file can be seen from outside.
struct Places {
    is_ambient: bool,
    /// The way to a scope, and the name at the top of the file.
    by_scope: FxHashMap<i64, (String, Option<String>)>,
}

impl Places {
    fn of(declarations: &Declarations) -> Self {
        let class_names: FxHashMap<i64, &str> = declarations
            .symbols
            .iter()
            .filter(|symbol| symbol.is_container())
            .filter_map(|symbol| Some((symbol.class_scope?, &*symbol.name)))
            .collect();
        let mut by_scope: FxHashMap<i64, (String, Option<String>)> =
            FxHashMap::from_iter([(0, (String::new(), None))]);
        let mut seen: FxHashMap<String, u32> = FxHashMap::default();
        for scope in &declarations.scopes {
            if scope.id == 0 || !matches!(&*scope.kind, "namespace" | "class" | "interface") {
                continue;
            }
            let Some((outer, top)) = by_scope.get(&scope.parent.unwrap_or(0)) else { continue };
            let name = class_names.get(&scope.id).copied().or(scope.owner.as_deref());
            let name = name.unwrap_or(AMBIENT);
            let path = format!("{outer}/{} {name}", scope.kind);
            let top = top.clone().unwrap_or_else(|| name.to_owned());
            let nth = seen.entry(path.clone()).or_default();
            by_scope.insert(scope.id, (format!("{path} {nth}"), Some(top)));
            *nth += 1;
        }
        let is_ambient =
            declarations.symbols.iter().any(|symbol| symbol.is_global || symbol.is_quoted);
        Self { is_ambient, by_scope }
    }

    /// The way to the place, and the group. Nothing inside of a function.
    fn find(&self, scope: i64, name: &str) -> Option<(&str, String)> {
        let (path, top) = self.by_scope.get(&scope)?;
        let group = if self.is_ambient { AMBIENT } else { top.as_deref().unwrap_or(name) };
        Some((path, group.to_owned()))
    }
}

impl Surface {
    fn of(declarations: &Declarations) -> Self {
        let places = Places::of(declarations);
        let mut surface = Self {
            groups: FxHashMap::default(),
            declared: IndexMap::new(),
            mentioned: FxHashSet::from_iter([AMBIENT.to_owned()]),
            exported: FxHashSet::default(),
            ids: declarations.symbols.iter().map(|symbol| symbol.id).collect(),
        };
        for (index, symbol) in declarations.symbols.iter().enumerate() {
            let scope = match symbol.class_scope {
                Some(scope) if !symbol.is_container() => scope,
                _ => symbol.scope,
            };
            let beside = symbol.beside.as_ref().filter(|_| scope == 0);
            let beside = beside.map(|parent| (format!("/{parent}"), parent.clone()));
            let found =
                places.find(scope, &symbol.name).map(|(place, top)| (place.to_owned(), top));
            let Some((place, top)) = beside.or(found) else { continue };
            // `box[KEY]()` and `box[Key.Open]()` go by it.
            let is_constant = matches!(&*symbol.kind, "const" | "enum") && symbol.is_exported;
            let shape = Shape::Symbol {
                place: place.clone(),
                name: symbol.name.clone(),
                kind: symbol.kind.clone(),
                flags: [
                    symbol.is_exported,
                    symbol.is_default_export,
                    symbol.has_body,
                    symbol.is_static,
                    symbol.is_private,
                    symbol.is_global,
                    symbol.is_quoted,
                ],
                value_type: symbol.value_type.clone(),
                value: symbol.value.clone().filter(|_| is_constant),
            };
            let group = surface.group(&top, places.is_ambient);
            group.shapes.push(shape.clone());
            group.is_namespace |= symbol.kind == "namespace";
            let key = (place, symbol.name.clone());
            let declared = surface.declared.entry(key).or_insert_with(|| Declared {
                top,
                shapes: Vec::new(),
                members: Vec::new(),
            });
            declared.shapes.push(shape);
            declared.members.push(index);
            if let Some(value_type) = &symbol.value_type {
                if declarations.package.is_some() {
                    surface.mentioned.extend(names_in_go(value_type));
                } else if let Ok(value_type) = serde_json::from_str(value_type) {
                    add_names_in(&value_type, &mut surface.mentioned);
                }
            }
            if symbol.is_exported || symbol.is_default_export {
                surface.exported.insert(symbol.name.clone());
            }
        }
        for base in &declarations.bases {
            let Some((place, top)) = places.find(base.scope, &base.child) else { continue };
            let shape = Shape::Base {
                place: place.to_owned(),
                names: [&base.child, &base.child_kind, &base.relation, &base.simple_name]
                    .map(String::clone),
                qualified_name: base.qualified_name.clone(),
            };
            surface.group(&top, places.is_ambient).shapes.push(shape);
            let written = base.qualified_name.as_ref().unwrap_or(&base.simple_name);
            surface.mentioned.insert(first_part(written).to_owned());
            if declarations.package.is_some() {
                surface.mentioned.extend(names_in_go(written));
            }
        }
        surface
    }

    fn group(&mut self, top: &str, is_ambient: bool) -> &mut Group {
        self.groups
            .entry(top.to_owned())
            .or_insert_with(|| Group { shapes: Vec::new(), is_namespace: is_ambient })
    }
}

fn is_go(path: &str) -> bool {
    codemap_text::has_go_ending(path)
}

fn package_of(path: &str, scopes: &[Scope]) -> Option<String> {
    is_go(path).then(|| {
        let file = scopes.iter().find(|scope| scope.id == 0);
        file.and_then(|scope| scope.owner.clone()).unwrap_or_default()
    })
}

/// All that can be a name of the package, or one of another: `store.Store`.
fn names_in_go(text: &str) -> impl Iterator<Item = String> {
    let words = text.split(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | '.')));
    words.filter(|word| !word.is_empty()).map(|word| {
        let end = word.match_indices('.').nth(1).map_or(word.len(), |(dot, _)| dot);
        word[..end].to_owned()
    })
}

fn first_part(name: &str) -> &str {
    name.split('.').next().unwrap_or(name)
}

/// The names that a type is written with, see `src/value-type.ts`.
fn add_names_in(value_type: &Value, names: &mut FxHashSet<String>) {
    match value_type {
        Value::String(name) => {
            names.insert(first_part(name).to_owned());
        }
        Value::Object(properties) => {
            properties.values().for_each(|value| add_names_in(value, names));
        }
        Value::Array(path) => {
            let mut path = path.iter();
            match path.next() {
                Some(Value::String(root)) => {
                    names.insert(root.clone());
                }
                Some(Value::Object(root)) => {
                    if let Some(value_type) = root.get("type") {
                        add_names_in(value_type, names);
                    }
                    let lists = ["argument", "constructs"].map(|key| root.get(key));
                    let lists = lists.into_iter().flatten().filter_map(Value::as_array);
                    names.extend(lists.flatten().filter_map(Value::as_str).map(str::to_owned));
                }
                _ => {}
            }
            for argument in path.filter_map(|step| step.get(0)) {
                add_names_in(argument, names);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

/// What a file imports and exports, by name.
struct Links {
    /// Where each comes from.
    exports: FxHashMap<String, Vec<[Option<String>; 4]>>,
    /// Exports that are declared here, with the name that they have here.
    published: FxHashMap<String, String>,
    /// Exports from another file.
    passed_on: FxHashSet<String>,
    imports: FxHashMap<String, Vec<[Option<String>; 3]>>,
}

const EXPORTS: &str = "
    SELECT name, CAST(is_re_export AS TEXT), re_export_source, re_export_resolved_path,
           re_export_imported_name
    FROM exports WHERE file_path = ? ORDER BY id";
const IMPORTS: &str = "
    SELECT s.local_name, s.source, s.imported_name,
           COALESCE(i.resolved_path, (
             SELECT o.resolved_path FROM imports o
             WHERE o.file_path = s.file_path AND o.source = s.source
               AND o.resolved_path IS NOT NULL
             ORDER BY o.id DESC LIMIT 1
           ))
    FROM import_specifiers s LEFT JOIN imports i ON i.id = s.import_id
    WHERE s.file_path = ? ORDER BY s.id";

impl Links {
    fn read(db: &Connection, path: &str) -> rusqlite::Result<Self> {
        let mut links = Self {
            exports: FxHashMap::default(),
            published: FxHashMap::default(),
            passed_on: FxHashSet::default(),
            imports: FxHashMap::default(),
        };
        let mut statement = db.prepare_cached(EXPORTS)?;
        let mut rows = statement.query([path])?;
        while let Some(row) = rows.next()? {
            let name: String = row.get(0)?;
            let origin: [Option<String>; 4] = [row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?];
            let [is_re_export, source, _, imported_name] = &origin;
            let has_source = source.as_ref().is_some_and(|source| !source.is_empty());
            if is_re_export.as_deref() == Some("1") && has_source {
                links.passed_on.insert(name.clone());
            } else {
                let local = imported_name.clone().unwrap_or_else(|| name.clone());
                links.published.insert(name.clone(), local);
            }
            links.exports.entry(name).or_default().push(origin);
        }
        let mut statement = db.prepare_cached(IMPORTS)?;
        let mut rows = statement.query([path])?;
        while let Some(row) = rows.next()? {
            let source = [row.get(1)?, row.get(2)?, row.get(3)?];
            links.imports.entry(row.get(0)?).or_default().push(source);
        }
        Ok(links)
    }
}

impl Replacement {
    /// `next` has the rows that come in place of those in the index.
    pub(crate) fn plan(db: &Connection, path: &str, next: &Rows) -> rusqlite::Result<Self> {
        let stored = Declarations::stored(db, path)?;
        let next = Declarations::new(path, next);
        let before = Before {
            path: path.to_owned(),
            surface: Surface::of(&stored),
            links: Links::read(db, path)?,
            types: stored.types(),
        };
        let after = Surface::of(&next);
        let old = &before.surface;
        let in_same_package = stored.package == next.package;
        let is_same = |a: &Group, b: &Group| in_same_package && a.shapes == b.shapes;
        let changed_groups: FxHashSet<String> =
            changed_keys(&old.groups, &after.groups, is_same).collect();
        let is_namespace = |top: &str| {
            [old, &after]
                .iter()
                .any(|surface| surface.groups.get(top).is_some_and(|group| group.is_namespace))
        };

        let mut kept = vec![None; next.symbols.len()];
        let mut changed_at_top = FxHashSet::default();
        for (key, now) in &after.declared {
            // The parts of a namespace are found through all of its parts.
            let is_moved = is_namespace(&now.top) && changed_groups.contains(&now.top);
            match old.declared.get(key) {
                Some(then) if then.shapes == now.shapes && !is_moved => {
                    for (&then, &now) in then.members.iter().zip(&now.members) {
                        kept[now] = Some(old.ids[then]);
                    }
                }
                _ if key.0.is_empty() => {
                    changed_at_top.insert(key.1.clone());
                }
                _ => {}
            }
        }
        let gone = old.declared.keys().filter(|key| !after.declared.contains_key(*key));
        changed_at_top.extend(gone.filter(|key| key.0.is_empty()).map(|key| key.1.clone()));
        let tops = old.groups.keys().chain(after.groups.keys());
        let namespaces = tops.filter(|top| is_namespace(top)).cloned().collect();
        Ok(Self {
            types_now: next.types(),
            before,
            changed_groups,
            changed_at_top,
            namespaces,
            kept,
        })
    }

    /// After the new rows are stored and their imports are resolved.
    pub(crate) fn compare(&self, db: &Connection) -> rusqlite::Result<FileChange> {
        let old = &self.before.links;
        let now = Links::read(db, &self.before.path)?;
        let moved: FxHashSet<String> =
            changed_keys(&old.exports, &now.exports, |a, b| a == b).collect();
        let published = || old.published.iter().chain(&now.published);
        let is_changed = |local: &String| {
            self.changed_at_top.contains(local)
                || self.namespaces.contains(local) && self.changed_groups.contains(local)
        };
        let changed = published().filter(|(_, local)| is_changed(local)).map(|(name, _)| name);
        let names: FxHashSet<String> = moved.iter().chain(changed).cloned().collect();
        // Nobody has come through an export without a declaration, so nothing says
        // who would.
        let led_nowhere = |name: &String| {
            old.published.get(name).is_some_and(|local| {
                !self.before.surface.groups.contains_key(local) && !old.imports.contains_key(local)
            })
        };
        let is_new = |name: &&String| !old.exports.contains_key(*name) || led_nowhere(name);
        let new = names.iter().filter(is_new).cloned().collect();

        let Surface { mentioned, exported, .. } = &self.before.surface;
        let is_type_changed = |local: &String| {
            self.changed_groups.contains(local) || now.imports.get(local) != old.imports.get(local)
        };
        let published_before: FxHashSet<&String> = old.published.values().collect();
        let are_types_changed = mentioned.iter().any(is_type_changed)
            || exported
                .iter()
                .any(|name| !published_before.contains(name) && is_type_changed(name))
            || moved
                .iter()
                .any(|name| now.passed_on.contains(name) || old.passed_on.contains(name));
        let retyped = old.published.iter().filter(|(_, local)| is_type_changed(local));
        let retyped = retyped.map(|(name, _)| name.clone()).collect();
        let kind_changed = published().filter(|(_, local)| {
            self.before.types.contains(*local) != self.types_now.contains(*local)
        });
        let moved_or_retyped =
            moved.iter().chain(kind_changed.map(|(name, _)| name)).cloned().collect();
        // Behind `export = name`, a namespace passes on what stands at the top.
        let mut defaults = published().filter(|(name, _)| *name == "default");
        let is_namespace_default = defaults.any(|(_, local)| self.namespaces.contains(local));
        let is_seen_everywhere = moved.contains("*")
            || self.changed_groups.contains(AMBIENT)
            || is_namespace_default && !self.changed_groups.is_empty();
        Ok(FileChange {
            path: self.before.path.clone(),
            of_package: is_go(&self.before.path).then(|| self.changed_groups.clone()),
            names: if is_seen_everywhere { Names::All } else { Names::These(names) },
            moved,
            new,
            are_types_changed,
            retyped,
            moved_or_retyped,
        })
    }
}

fn changed_keys<'a, T>(
    before: &'a FxHashMap<String, T>,
    after: &'a FxHashMap<String, T>,
    is_equal: impl Fn(&T, &T) -> bool + 'a,
) -> impl Iterator<Item = String> + 'a {
    let is_changed = move |key: &&String| match (before.get(*key), after.get(*key)) {
        (Some(before), Some(after)) => !is_equal(before, after),
        _ => true,
    };
    let new = after.keys().filter(|key| !before.contains_key(*key));
    before.keys().chain(new).filter(is_changed).cloned()
}
