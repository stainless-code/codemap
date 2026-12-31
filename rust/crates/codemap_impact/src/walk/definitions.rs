use std::hash::Hash;
use std::rc::Rc;
use std::sync::LazyLock;

use codemap_db::unfollowed;
use codemap_text::has_go_ending;
use rusqlite::{Connection, Row};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;

use crate::class_members::MemberName;
use crate::java_calls;
use crate::sql::{has_rows, json, rows};

/// A symbol with the name of something that is asked for or called.
#[derive(Clone, Debug)]
pub(crate) struct Definition {
    pub(crate) id: i64,
    pub(crate) file_path: String,
    pub(crate) name: String,
    pub(crate) parent_name: Option<String>,
    pub(crate) kind: String,
    pub(crate) line_start: u32,
    pub(crate) scope: i64,
    pub(crate) member_name: MemberName,
    /// The names that lead to it in its object: `api.users.save`.
    pub(crate) is_in_object: bool,
    pub(crate) is_member: bool,
    pub(crate) is_in_namespace: bool,
}

/// What counts as one definition: all overloads of a function together.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct DefinitionNode {
    file_path: String,
    scope: i64,
    parent_name: Option<String>,
    member_name: MemberName,
}

impl Definition {
    pub(crate) fn node(&self) -> DefinitionNode {
        DefinitionNode {
            file_path: self.file_path.clone(),
            scope: self.scope,
            parent_name: self.parent_name.clone().filter(|name| !name.is_empty()),
            member_name: self.member_name.clone(),
        }
    }

    fn read(row: &Row) -> rusqlite::Result<Rc<Self>> {
        let name: String = row.get(2)?;
        let columns = row.get::<_, u32>(9)?.saturating_sub(row.get(8)?);
        Ok(Rc::new(Self {
            id: row.get(0)?,
            file_path: row.get(1)?,
            member_name: MemberName::new(&name, columns, row.get_ref(10)?.as_str()?),
            name,
            parent_name: row.get(3)?,
            kind: row.get(4)?,
            line_start: row.get(5)?,
            scope: row.get(7)?,
            is_in_object: row.get_ref(11)?.as_str_or_null()?.is_some(),
            is_member: row.get(12)?,
            is_in_namespace: row.get(13)?,
        }))
    }
}

/// A row of `calls`.
#[derive(Clone, Debug)]
pub(crate) struct CallSite {
    pub(crate) id: i64,
    pub(crate) file_path: String,
    pub(crate) line_start: u32,
    pub(crate) column_start: u32,
    pub(crate) caller_name: String,
    pub(crate) caller_symbol_id: Option<i64>,
    pub(crate) callee_name: String,
    pub(crate) callee_symbol_id: Option<i64>,
    pub(crate) callee_kind: Option<String>,
    resolution: Option<String>,
    pub(crate) receiver_symbol_id: Option<i64>,
    /// It makes the function, and doesn't run it.
    pub(crate) creates: bool,
    /// The function in an object that it certainly runs.
    pub(crate) object_function_id: Option<i64>,
}

impl CallSite {
    /// Where a name stands that nobody has to call.
    pub(crate) const fn of_use(
        file_path: String,
        line_start: u32,
        column_start: u32,
        name: String,
    ) -> Self {
        Self {
            id: 0,
            file_path,
            line_start,
            column_start,
            caller_name: String::new(),
            caller_symbol_id: None,
            callee_name: name,
            callee_symbol_id: None,
            callee_kind: None,
            resolution: None,
            receiver_symbol_id: None,
            creates: false,
            object_function_id: None,
        }
    }

    /// An import that couldn't be followed to the end.
    pub(crate) fn is_unfollowed_import(&self) -> bool {
        self.callee_symbol_id.is_none()
            && matches!(self.resolution.as_deref(), Some("imported" | "re-exported"))
    }

    pub(crate) fn is_of_library(&self) -> bool {
        self.resolution.as_deref() == Some("library")
    }

    /// `close(done)` in Go, which is never a function of the project.
    pub(crate) fn is_built_into_go(&self) -> bool {
        self.resolution.as_deref() == Some("global") && has_go_ending(&self.file_path)
    }

    pub(crate) fn is_of_unknown_value(&self) -> bool {
        match self.callee_kind.as_deref() {
            None => self.resolution.as_deref() == Some("unresolved"),
            Some(kind) => !is_definition(kind) && !self.is_of_library(),
        }
    }

    pub(crate) fn leads_to_definition(&self) -> bool {
        self.callee_kind.as_deref().is_some_and(is_definition)
    }
}

pub(crate) fn is_callable(kind: &str) -> bool {
    matches!(kind, "function" | "class")
}

pub(crate) fn is_member_kind(kind: &str) -> bool {
    matches!(kind, "method" | "getter" | "setter" | "property")
}

pub(crate) fn is_definition(kind: &str) -> bool {
    is_callable(kind) || is_member_kind(kind)
}

/// A parameter of a constructor that is also a property.
const KIND: &str = "CASE WHEN s.kind = 'param' AND s.class_scope_id IS NOT NULL
                THEN 'property' ELSE s.kind END";

static DEFINITIONS_NAMED: LazyLock<String> = LazyLock::new(|| {
    let columns = format!(include_str!("definition.sql"), kind = KIND);
    format!(
        "SELECT {columns}
         FROM json_each(?) wanted
         CROSS JOIN symbols s ON s.name = wanted.value
         WHERE s.file_path NOT IN {}
         ORDER BY s.file_path, s.line_start",
        unfollowed::PATHS
    )
});

static DEFINITIONS_BY_ID: LazyLock<String> = LazyLock::new(|| {
    let columns = format!(include_str!("definition.sql"), kind = KIND);
    format!(
        "SELECT {columns}
         FROM json_each(?) wanted
         CROSS JOIN symbols s ON s.id = wanted.value"
    )
});

/// From all files, in the order of their paths.
pub(super) fn find_definitions<'a>(
    db: &Connection,
    names: impl IntoIterator<Item = &'a str>,
) -> rusqlite::Result<Vec<Rc<Definition>>> {
    let mut seen = FxHashSet::default();
    let names: Vec<_> = names.into_iter().filter(|name| seen.insert(*name)).collect();
    rows(db, &DEFINITIONS_NAMED, [json(&names)], Definition::read)
}

pub(super) fn find_definitions_by_id(
    db: &Connection,
    ids: &[i64],
) -> rusqlite::Result<Vec<Rc<Definition>>> {
    rows(db, &DEFINITIONS_BY_ID, [json(ids)], Definition::read)
}

#[derive(Clone, Copy, Debug)]
pub(super) enum By {
    Id,
    CalleeName,
    CalleeId,
    CallerName,
}

pub(super) fn find_call_sites<T: Serialize>(
    db: &Connection,
    by: By,
    values: &[T],
) -> rusqlite::Result<Vec<CallSite>> {
    if values.is_empty() {
        return Ok(Vec::new());
    }
    let mut found = read_call_sites(db, by, values)?;
    if matches!(by, By::CalleeId) {
        let overloaded = java_calls::of_overloads(db, &json(values))?;
        let ids: Vec<_> = overloaded.keys().collect();
        for mut call in read_call_sites(db, By::Id, &ids)? {
            call.callee_symbol_id = overloaded.get(&call.id).copied();
            call.callee_kind = Some("method".to_owned());
            found.push(call);
        }
    }
    Ok(found)
}

fn read_call_sites<T: Serialize>(
    db: &Connection,
    by: By,
    values: &[T],
) -> rusqlite::Result<Vec<CallSite>> {
    let column = match by {
        By::Id => "id",
        By::CalleeName => "callee_name",
        By::CalleeId => "callee_symbol_id",
        By::CallerName => "caller_name",
    };
    // A name in another language means something else.
    let followed = match by {
        By::CalleeName | By::CallerName => {
            format!(" WHERE c.file_path NOT IN {}", unfollowed::PATHS)
        }
        By::Id | By::CalleeId => String::new(),
    };
    let sql = format!(
        "SELECT c.id, c.file_path, c.line_start, c.column_start, c.caller_name, c.caller_symbol_id,
                c.callee_name, c.callee_symbol_id, {KIND}, c.callee_resolution_kind,
                c.receiver_symbol_id, COALESCE(c.provenance = 'creates', 0)
         FROM json_each(?) wanted
         CROSS JOIN calls c ON c.{column} = wanted.value
         LEFT JOIN symbols s ON s.id = c.callee_symbol_id{followed}"
    );
    rows(db, &sql, [json(values)], |row| {
        Ok(CallSite {
            id: row.get(0)?,
            file_path: row.get(1)?,
            line_start: row.get(2)?,
            column_start: row.get(3)?,
            caller_name: row.get(4)?,
            caller_symbol_id: row.get(5)?,
            callee_name: row.get(6)?,
            callee_symbol_id: row.get(7)?,
            callee_kind: row.get(8)?,
            resolution: row.get(9)?,
            receiver_symbol_id: row.get(10)?,
            creates: row.get(11)?,
            object_function_id: None,
        })
    })
}

/// Rows that were read for a key, so that each key is asked for once.
pub(super) struct Remembered<K, V>(FxHashMap<K, Vec<Rc<V>>>);

impl<K, V> Default for Remembered<K, V> {
    fn default() -> Self {
        Self(FxHashMap::default())
    }
}

impl<K: Clone + Eq + Hash, V> Remembered<K, V> {
    /// Reads what `find` gives for the keys that nobody asked for yet.
    pub(super) fn read(
        &mut self,
        keys: impl IntoIterator<Item = K>,
        find: impl FnOnce(&[K]) -> rusqlite::Result<Vec<Rc<V>>>,
        key_of: impl Fn(&V) -> K,
    ) -> rusqlite::Result<()> {
        let mut missing = Vec::new();
        for key in keys {
            if !self.0.contains_key(&key) {
                self.0.insert(key.clone(), Vec::new());
                missing.push(key);
            }
        }
        if missing.is_empty() {
            return Ok(());
        }
        for row in find(&missing)? {
            self.0.entry(key_of(&row)).or_default().push(row);
        }
        Ok(())
    }

    pub(super) fn get(&self, key: &K) -> &[Rc<V>] {
        self.0.get(key).map_or(&[], Vec::as_slice)
    }
}

/// `const { save } = store` or `const save = store.save`.
const IS_FROM_OBJECT: &str = include_str!("is_from_object.sql");

static FROM_OBJECT_AMONG: LazyLock<String> = LazyLock::new(|| {
    format!(
        "SELECT s.id FROM json_each(?) wanted
         CROSS JOIN symbols s ON s.id = wanted.value
         WHERE {IS_FROM_OBJECT}"
    )
});

pub(super) fn find_ids_from_object(db: &Connection, ids: &[i64]) -> rusqlite::Result<Vec<i64>> {
    rows(db, &FROM_OBJECT_AMONG, [json(ids)], |row| row.get(0))
}

static IS_ONE_FROM_OBJECT: LazyLock<String> =
    LazyLock::new(|| format!("SELECT 1 FROM symbols s WHERE s.id = ? AND {IS_FROM_OBJECT}"));

/// A parameter or a constant whose value nothing points to, so that going on by
/// its name would be a guess. A method doesn't count: a bare call never reaches
/// it.
static IS_UNKNOWN_VALUE: LazyLock<String> = LazyLock::new(|| {
    let offers_name = |module| format!(include_str!("offers_name.sql"), module = module);
    let is_unknown = format!(
        include_str!("unknown_value.sql"),
        is_from_object = IS_FROM_OBJECT,
        offers_name_of_load = offers_name("d.resolved_path"),
        offers_name_of_import = offers_name("i.resolved_path"),
    );
    format!("SELECT 1 FROM symbols s WHERE s.id = ? AND {is_unknown}")
});

/// Looks at the variable that a call goes to.
pub(super) struct Values<'db> {
    db: &'db Connection,
    unknown: FxHashMap<i64, bool>,
    from_object: FxHashMap<i64, bool>,
}

impl<'db> Values<'db> {
    pub(super) fn new(db: &'db Connection) -> Self {
        Self { db, unknown: FxHashMap::default(), from_object: FxHashMap::default() }
    }

    pub(super) fn is_unknown(&mut self, call: &CallSite) -> rusqlite::Result<bool> {
        check(self.db, &IS_UNKNOWN_VALUE, &mut self.unknown, call)
    }

    pub(super) fn is_from_object(&mut self, call: &CallSite) -> rusqlite::Result<bool> {
        check(self.db, &IS_ONE_FROM_OBJECT, &mut self.from_object, call)
    }
}

fn check(
    db: &Connection,
    sql: &str,
    known: &mut FxHashMap<i64, bool>,
    call: &CallSite,
) -> rusqlite::Result<bool> {
    let Some(id) = call.callee_symbol_id.filter(|_| !call.leads_to_definition()) else {
        return Ok(false);
    };
    if let Some(holds) = known.get(&id) {
        return Ok(*holds);
    }
    let holds = has_rows(db, sql, [id])?;
    known.insert(id, holds);
    Ok(holds)
}
