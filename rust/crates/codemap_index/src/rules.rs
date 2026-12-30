//! The rules of the config, as rows.

use codemap_db::rusqlite::{self, Connection};
use codemap_project::Config;
use codemap_project::config::{Boundary, Rule};

/// Puts them in the place of those that the index has.
pub(crate) fn store(db: &Connection, config: &Config) -> rusqlite::Result<()> {
    db.execute_batch(
        "DELETE FROM boundary_rules; DELETE FROM banned_import_rules;
         DELETE FROM banned_call_rules; DELETE FROM entry_file_globs;",
    )?;
    for Boundary { name, from_glob, to_glob, action } in &config.boundaries {
        db.prepare_cached(
            "INSERT INTO boundary_rules (name, from_glob, to_glob, action) VALUES (?, ?, ?, ?)",
        )?
        .execute([name, from_glob, to_glob, action])?;
    }
    for rule in &config.rules {
        match rule {
            Rule::BannedImport { name, from, source, message } => db
                .prepare_cached(
                    "INSERT INTO banned_import_rules (name, from_glob, source_glob, message) VALUES (?, ?, ?, ?)",
                )?
                .execute(rusqlite::params![name, from, source, message])?,
            Rule::BannedCall { name, from, callee, message } => db
                .prepare_cached(
                    "INSERT INTO banned_call_rules (name, from_glob, callee_glob, message) VALUES (?, ?, ?, ?)",
                )?
                .execute(rusqlite::params![name, from, callee, message])?,
        };
    }
    for glob in &config.entry_files {
        db.prepare_cached("INSERT OR IGNORE INTO entry_file_globs (glob) VALUES (?)")?
            .execute([glob])?;
    }
    Ok(())
}
