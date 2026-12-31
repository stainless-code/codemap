//! Tables that exist only while a query reads them, because filling them takes
//! longer than most queries.

mod computed;
mod hits;
mod uncertain;

use codemap_answers::{errors, sql};
use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_db::{FILE_MENTIONS, MODULE_OBJECT_USES};
use codemap_impact::all_module_object_uses;
use codemap_mentions::{Problem, find_mentions};
use codemap_project::{Config, Refusal};

use codemap_text::has_python_ending;

use crate::Question;

/// Gives what a search left out.
pub(crate) fn add_all(
    question: &Question,
    db: &Connection,
    config: &Config,
) -> Result<Vec<String>, String> {
    add_slow(db, config, question.sql, question.files)
        .and_then(|()| hits::add(question, db, config))
        .map_err(message)
}

fn message(problem: Problem) -> String {
    match problem {
        Problem::Index(error) => errors::message(&error),
        Problem::Project(Refusal(reason)) => reason,
    }
}

/// Makes `module_object_uses`, unless this connection has it already.
pub(crate) fn add_module_object_uses(db: &Connection) -> rusqlite::Result<()> {
    if is_there(db, "module_object_uses")? {
        return Ok(());
    }
    while_writable(db, || fill_module_object_uses(db))
}

/// Those that say the same for every query to this index.
fn add_slow(
    db: &Connection,
    config: &Config,
    sql: &str,
    files: Option<&[String]>,
) -> Result<(), Problem> {
    if sql::reads(sql, "module_object_uses") {
        add_module_object_uses(db)?;
    }
    if sql::reads(sql, "uncertain_uses") && !is_there(db, "uncertain_uses")? {
        while_writable(db, || uncertain::fill(db, config, files))?;
    }
    if sql::reads(sql, "file_mentions") && !is_there(db, "file_mentions")? {
        while_writable(db, || fill_file_mentions(db, config, files))?;
    }
    Ok(())
}

/// Also for tables that only this connection sees.
fn while_writable<T, E: From<rusqlite::Error>>(
    db: &Connection,
    change: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    let before: bool = db.pragma_query_value(None, "query_only", |row| row.get(0))?;
    db.pragma_update(None, "query_only", false)?;
    let changed = change();
    db.pragma_update(None, "query_only", before)?;
    changed
}

pub(crate) fn is_there(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    let found = db
        .query_row("SELECT 1 FROM temp.sqlite_schema WHERE name = ?", [table], |_| Ok(()))
        .optional()?;
    Ok(found.is_some())
}

fn fill_file_mentions(
    db: &Connection,
    config: &Config,
    files: Option<&[String]>,
) -> Result<(), Problem> {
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
    let unlinked = unlinked?;
    let has_python = unlinked.iter().any(|path| has_python_ending(path));
    let mentions = find_mentions(db, config, unlinked, files)?;
    db.execute_batch(FILE_MENTIONS)?;
    let mut insert = db.prepare("INSERT INTO temp.file_mentions VALUES (?, ?, ?, ?, ?)")?;
    for mention in mentions {
        let kind = (mention.is_note, mention.is_string);
        insert.execute((mention.path, mention.named_in, mention.line, kind.0, kind.1))?;
    }
    if has_python && let Some(modules) = codemap_index::python_modules(config) {
        uncertain::add_name_mentions(db, config, &modules, files)?;
        db.execute_batch(
            "INSERT INTO temp.file_mentions
             SELECT path, named_in, line_start, is_note, 0 FROM temp.name_mentions
             WHERE path GLOB '*.py*' AND path IN (SELECT path FROM temp.unlinked_files)",
        )?;
    }
    Ok(())
}

fn fill_module_object_uses(db: &Connection) -> rusqlite::Result<()> {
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
