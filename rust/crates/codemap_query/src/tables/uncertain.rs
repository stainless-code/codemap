//! `uncertain_uses`: things in Python that no code uses, but that a decorator, a
//! framework, a test tool or a text may use.

use codemap_db::UNCERTAIN_USES;
use codemap_db::rusqlite::Connection;
use codemap_mentions::{Problem, find_name_mentions};
use codemap_project::Config;

const MENTIONS: &str = "
    DROP TABLE IF EXISTS temp.name_mentions;
    CREATE TEMP TABLE name_mentions (path, name, named_in, line_start, is_note)";

pub(super) fn fill(
    db: &Connection,
    config: &Config,
    files: Option<&[String]>,
) -> Result<(), Problem> {
    db.execute_batch(MENTIONS)?;
    let modules = codemap_index::python_modules(config);
    if let Some(modules) = modules {
        let mut insert = db.prepare("INSERT INTO temp.name_mentions VALUES (?, ?, ?, ?, ?)")?;
        for mention in find_name_mentions(db, config, &modules, files)? {
            let place = (mention.named_in, mention.line, mention.is_note);
            insert.execute((mention.path, mention.name, place.0, place.1, place.2))?;
        }
    }
    db.execute_batch(UNCERTAIN_USES)?;
    db.execute_batch(include_str!("uncertain.sql"))?;
    Ok(())
}
