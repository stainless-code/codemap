//! Tables that exist only while a query reads them, because filling them takes
//! longer than most queries.

use codemap_answers::{errors, sql};
use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_db::{FILE_MENTIONS, MODULE_OBJECT_USES};
use codemap_impact::all_module_object_uses;
use codemap_mentions::{Problem, find_mentions};
use codemap_project::{Config, Refusal};

type Fill = fn(&Connection, &Config) -> Result<(), Problem>;

const TABLES: [(&str, Fill); 2] =
    [("file_mentions", fill_file_mentions), ("module_object_uses", fill_module_object_uses)];

/// Makes those that `sql` reads, unless this connection has them already.
pub(crate) fn add_tables(db: &Connection, config: &Config, sql: &str) -> Result<(), String> {
    try_add_tables(db, config, sql).map_err(|problem| match problem {
        Problem::Index(error) => errors::message(&error),
        Problem::Project(Refusal(reason)) => reason,
    })
}

fn try_add_tables(db: &Connection, config: &Config, sql: &str) -> Result<(), Problem> {
    for (table, fill) in TABLES {
        if sql::reads(sql, table) && !is_there(db, table)? {
            let before: bool = db.pragma_query_value(None, "query_only", |row| row.get(0))?;
            db.pragma_update(None, "query_only", false)?;
            let filled = fill(db, config);
            db.pragma_update(None, "query_only", before)?;
            filled?;
        }
    }
    Ok(())
}

fn is_there(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    let found = db
        .query_row("SELECT 1 FROM temp.sqlite_schema WHERE name = ?", [table], |_| Ok(()))
        .optional()?;
    Ok(found.is_some())
}

fn fill_file_mentions(db: &Connection, config: &Config) -> Result<(), Problem> {
    // SQLite looks for a name in `temp` first, so the query reads this copy of
    // the slow view.
    db.execute_batch(
        "DROP TABLE IF EXISTS temp.unlinked_files;
         CREATE TEMP TABLE unlinked_files AS SELECT path FROM main.unlinked_files;",
    )?;
    let unlinked: rusqlite::Result<Vec<String>> = db
        .prepare("SELECT path FROM temp.unlinked_files")?
        .query_map([], |row| row.get(0))?
        .collect();
    let mentions = find_mentions(db, config, unlinked?)?;
    db.execute_batch(FILE_MENTIONS)?;
    let mut insert = db.prepare("INSERT INTO temp.file_mentions VALUES (?, ?, ?, ?)")?;
    for mention in mentions {
        insert.execute((mention.path, mention.named_in, mention.line, mention.is_note))?;
    }
    Ok(())
}

fn fill_module_object_uses(db: &Connection, _: &Config) -> Result<(), Problem> {
    let uses = all_module_object_uses(db)?;
    db.execute_batch(MODULE_OBJECT_USES)?;
    let mut insert = db.prepare("INSERT INTO temp.module_object_uses VALUES (?, ?, ?, ?)")?;
    for found in uses {
        insert.execute((
            found.module,
            found.name,
            found.place.file_path,
            found.place.line_start,
        ))?;
    }
    Ok(())
}
