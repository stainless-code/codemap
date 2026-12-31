//! Tables that exist only while a query reads them, because filling them takes
//! longer than most queries.

mod env_files;
mod go;
mod hits;
mod published;
mod uncertain;
pub(crate) mod views;

use codemap_answers::{errors, sql};
use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_db::{FILE_MENTIONS, has_query_table, while_writable};
use codemap_impact::{Doubt, add_module_object_uses};
use codemap_mentions::{Problem, find_mentions};
use codemap_modules::find_kept_imports;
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
        .and_then(|()| env_files::add(question, db, config))
        .and_then(|()| hits::add(question, db, config))
        .map_err(message)
}

fn message(problem: Problem) -> String {
    match problem {
        Problem::Index(error) => errors::message(&error),
        Problem::Project(Refusal(reason)) => reason,
    }
}

/// What the lists of unused code know about one name.
pub(crate) fn uncertain_use(
    db: &Connection,
    config: &Config,
    file: &str,
    name: &str,
) -> Result<Option<Doubt>, String> {
    const DOUBT: &str = "SELECT why, seen_at FROM uncertain_uses
         WHERE file_path = ? AND name = ? AND used IN ('possibly', 'unknown')";
    let read = || -> Result<Option<Doubt>, Problem> {
        add_slow(db, config, DOUBT, None)?;
        let found = db.query_row(DOUBT, [file, name], |row| {
            Ok(Doubt { why: row.get(0)?, seen_at: row.get(1)? })
        });
        Ok(found.optional()?)
    };
    read().map_err(message)
}

/// The module by its name first, then the file by its path.
pub(crate) fn who_names_file(
    db: &Connection,
    config: &Config,
    file: &str,
) -> Result<Option<String>, String> {
    const PLACE: &str = "SELECT named_in || ':' || line_start FROM file_mentions
         WHERE path = ? AND is_note = 0 ORDER BY named_in, line_start LIMIT 1";
    if let Some(Doubt { seen_at: Some(place), .. }) = uncertain_use(db, config, file, "*")? {
        return Ok(Some(place));
    }
    let read = || -> Result<Option<String>, Problem> {
        add_slow(db, config, PLACE, None)?;
        Ok(db.query_row(PLACE, [file], |row| row.get(0)).optional()?)
    };
    read().map_err(message)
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
    if sql::reads(sql, "uncertain_uses") {
        if !has_query_table(db, "uncertain_uses")? {
            while_writable(db, || uncertain::fill(db, config, files))?;
        }
        if !uncertain::is_about_files(sql) && !has_query_table(db, "has_script_names")? {
            while_writable(db, || uncertain::add_script_names(db, config, files))?;
        }
    }
    if config.languages.python && sql::reads(sql, "kept_import_files") {
        while_writable(db, || add_kept_import_files(db, config))?;
    }
    if sql::reads(sql, "file_mentions") && !has_query_table(db, "file_mentions")? {
        while_writable(db, || fill_file_mentions(db, config, files))?;
    }
    Ok(())
}

fn add_kept_import_files(db: &Connection, config: &Config) -> Result<(), Problem> {
    db.execute_batch(
        "DROP TABLE IF EXISTS temp.kept_import_files;
         CREATE TEMP TABLE kept_import_files (path PRIMARY KEY, said_in);",
    )?;
    let mut insert = db.prepare(
        "INSERT OR IGNORE INTO temp.kept_import_files
         SELECT path, ? FROM files WHERE language = 'python' AND '/' || path GLOB ?",
    )?;
    let manifests = codemap_index::python_manifests(config);
    for kept in find_kept_imports(&config.root, &manifests) {
        insert.execute([kept.said_in, kept.pattern])?;
    }
    Ok(())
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
