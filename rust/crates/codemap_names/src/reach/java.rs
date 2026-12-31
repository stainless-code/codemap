//! In Java a file names types of its own package without an import, and types in the bases
//! of others. So a type that comes, goes or gets another base counts for everybody who
//! writes one of the names.

use rusqlite::{Connection, Row};
use rustc_hash::{FxHashMap, FxHashSet};

use super::{Paths, ask, json};

/// What others see of a file.
#[derive(PartialEq, Eq, Hash)]
enum Seen {
    /// `a.b.Map.Entry` with its id
    Type {
        id: i64,
        name: String,
        full: String,
    },
    Base {
        child: String,
        written: String,
    },
    /// A method or a field, with its type.
    Member {
        id: i64,
        signature: String,
        value_type: Option<String>,
    },
}

/// What the changed files declared before.
#[derive(Default)]
pub(super) struct ChangedTypes(FxHashMap<String, FxHashSet<Seen>>);

/// The files that somebody has to look at again.
pub(super) struct Found {
    /// They write a name that can mean something else now.
    pub(super) users: Paths,
    /// Others see something else of them.
    pub(super) changed: Paths,
}

/// Nobody outside of a function sees a type in it.
const TYPES: &str = "
    WITH RECURSIVE type(id, name, full, body) AS (
      SELECT s.id, s.name, coalesce(p.owner_symbol_name || '.', '') || s.name, s.class_scope_id
      FROM symbols s JOIN scopes p ON p.file_path = s.file_path AND p.local_id = 0
      WHERE s.file_path = ?1 AND s.scope_local_id = 0
        AND s.kind IN ('class', 'interface', 'enum', 'record')
      UNION ALL
      SELECT s.id, s.name, type.full || '.' || s.name, s.class_scope_id
      FROM type CROSS JOIN symbols s ON s.scope_local_id = type.body
      WHERE s.file_path = ?1 AND s.kind IN ('class', 'interface', 'enum', 'record')
    )
    SELECT id, name, full FROM type";

const BASES: &str = "
    SELECT child_name, coalesce(base_qualified_name, base_simple_name)
    FROM type_heritage WHERE child_file_path = ?";

const MEMBERS: &str = "
    SELECT id, signature, value_type FROM symbols
    WHERE file_path = ? AND class_scope_id IS NOT NULL
      AND kind NOT IN ('class', 'interface', 'enum', 'record')";

/// The names, and those of the types in them or in one of their bases.
const NAMES: &str = "
    WITH RECURSIVE type(name) AS (
      SELECT value FROM json_each(?)
      UNION
      SELECT h.base_simple_name FROM type
      CROSS JOIN symbols s ON s.name = type.name
        AND s.kind IN ('class', 'interface', 'enum', 'record')
      CROSS JOIN type_heritage h ON h.child_file_path = s.file_path AND h.child_name = s.name
      WHERE s.file_path LIKE '%.java'
    )
    SELECT name FROM type
    UNION
    SELECT member.name FROM type
    CROSS JOIN symbols s ON s.name = type.name
      AND s.kind IN ('class', 'interface', 'enum', 'record')
    CROSS JOIN symbols member ON member.file_path = s.file_path
      AND member.scope_local_id = s.class_scope_id
      AND member.kind IN ('class', 'interface', 'enum', 'record')
    WHERE s.file_path LIKE '%.java'";

const USERS: &str = "
    WITH name(name) AS (SELECT value FROM json_each(?))
    SELECT r.file_path FROM name CROSS JOIN \"references\" r ON r.name = name.name
    WHERE r.file_path LIKE '%.java'
    UNION
    -- `Inner` of `extends Outer.Inner`
    SELECT h.child_file_path FROM name CROSS JOIN type_heritage h ON h.base_simple_name = name.name
    WHERE h.child_file_path LIKE '%.java'";

impl ChangedTypes {
    /// Before the rows of a file are added, replaced or deleted.
    pub(super) fn note(&mut self, db: &Connection, path: &str) -> rusqlite::Result<()> {
        if codemap_text::has_java_ending(path) && !self.0.contains_key(path) {
            self.0.insert(path.to_owned(), read(db, path)?);
        }
        Ok(())
    }

    pub(super) fn find(self, db: &Connection) -> rusqlite::Result<Found> {
        let mut changed = Paths::default();
        let mut names = Paths::default();
        let mut full_names = Paths::default();
        #[expect(clippy::iter_over_hash_type, reason = "the result is a set")]
        for (path, before) in self.0 {
            let now = read(db, &path)?;
            for seen in before.symmetric_difference(&now) {
                match seen {
                    Seen::Type { name, full, .. } => {
                        names.insert(name.clone());
                        full_names.insert(full.clone());
                    }
                    Seen::Base { child, .. } => _ = names.insert(child.clone()),
                    Seen::Member { .. } => {}
                }
            }
            if before != now {
                changed.insert(path);
            }
        }
        if names.is_empty() {
            return Ok(Found { users: Paths::default(), changed });
        }
        full_names.extend(ask(db, NAMES, &[json(&names)])?);
        Ok(Found { users: ask(db, USERS, &[json(&full_names)])?, changed })
    }
}

fn read(db: &Connection, path: &str) -> rusqlite::Result<FxHashSet<Seen>> {
    let mut all = FxHashSet::default();
    let mut add = |sql: &str, seen: fn(&Row) -> rusqlite::Result<Seen>| {
        let mut statement = db.prepare_cached(sql)?;
        for seen in statement.query_map([path], seen)? {
            all.insert(seen?);
        }
        Ok::<_, rusqlite::Error>(())
    };
    add(TYPES, |row| Ok(Seen::Type { id: row.get(0)?, name: row.get(1)?, full: row.get(2)? }))?;
    add(BASES, |row| Ok(Seen::Base { child: row.get(0)?, written: row.get(1)? }))?;
    add(MEMBERS, |row| {
        Ok(Seen::Member { id: row.get(0)?, signature: row.get(1)?, value_type: row.get(2)? })
    })?;
    Ok(all)
}
