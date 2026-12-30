use codemap_db::rusqlite::{self, Connection};
use codemap_db::{FILE_MENTIONS, HITS, MODULE_OBJECT_USES};
use serde_json::{Value, json};

/// The SQL that creates each table and view of the index, and those that exist
/// for one query only.
pub fn read_schema(db: &Connection) -> rusqlite::Result<Value> {
    let entry = |name: &str, sql: &str| json!({ "name": name, "ddl": sql });
    let mut entries: Vec<Value> = db
        .prepare(
            "SELECT name, sql FROM sqlite_schema
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
             ORDER BY name",
        )?
        .query_map([], |row| Ok(entry(&row.get::<_, String>(0)?, &row.get::<_, String>(1)?)))?
        .collect::<Result<_, _>>()?;
    entries.push(entry("hits", HITS));
    entries.push(entry("file_mentions", FILE_MENTIONS));
    entries.push(entry("module_object_uses", MODULE_OBJECT_USES));
    Ok(entries.into())
}
