use codemap_db::rusqlite::{self, Connection};
use codemap_db::{ENV_FILE_VARIABLES, FILE_MENTIONS, HITS, MODULE_OBJECT_USES, UNCERTAIN_USES};
use schemars::JsonSchema;
use serde::Serialize;

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct TableDefinition {
    pub name: String,
    /// The SQL that creates it.
    pub ddl: String,
}

/// Each table and view of the index, and those that exist for one query only.
pub fn read_schema(db: &Connection) -> rusqlite::Result<Vec<TableDefinition>> {
    let mut tables: Vec<TableDefinition> = db
        .prepare(
            // Queries read `calls` through a view. Its table says what can be in it.
            "SELECT t.name, concat_ws(';\n\n-- `main.' || t.name || '` has its rows:\n', v.sql, t.sql)
             FROM sqlite_schema t
             LEFT JOIN temp.sqlite_schema v ON v.name = t.name AND v.type = 'view'
             WHERE t.type IN ('table', 'view') AND t.name NOT LIKE 'sqlite_%' AND t.sql IS NOT NULL
             ORDER BY t.name",
        )?
        .query_map([], |row| Ok(TableDefinition { name: row.get(0)?, ddl: row.get(1)? }))?
        .collect::<Result<_, _>>()?;
    let for_one_query = [
        ("hits", HITS),
        ("file_mentions", FILE_MENTIONS),
        ("uncertain_uses", UNCERTAIN_USES),
        ("env_file_variables", ENV_FILE_VARIABLES),
        ("module_object_uses", MODULE_OBJECT_USES),
    ];
    tables.extend(
        for_one_query
            .map(|(name, ddl)| TableDefinition { name: name.to_owned(), ddl: ddl.to_owned() }),
    );
    Ok(tables)
}
