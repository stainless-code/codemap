use std::time::Instant;

use codemap_answers::errors;
use codemap_db::rusqlite::Connection;
use codemap_index::{Freshness, Line, Need, Opened, open_current};
use codemap_project::{Config, Refusal};
use codemap_recipes::record_run;

use crate::output::note;

/// The index for an answer, up to date unless nobody wants that. It can only be
/// read, and shows one moment. The notes about it go to stderr.
pub(crate) fn open_index(config: &Config, need: &Need) -> Result<Connection, Refusal> {
    let Opened { db, freshness } = find_index(config, need)?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    Ok(db)
}

/// An index in memory. Nothing is written for it.
pub(crate) fn index_in_memory(config: &Config) -> Result<Connection, Refusal> {
    let started = Instant::now();
    let mut report = |line| {
        if let Line::Note(line) = line {
            note(line);
        }
    };
    let (db, files) = codemap_index::index_in_memory(config, &mut report)
        .map_err(|problem| Refusal(problem.to_string()))?;
    note(format!(
        "Ephemeral: indexed {files} file(s) in {}ms in memory; nothing written to the state dir.",
        started.elapsed().as_millis()
    ));
    Ok(db)
}

/// Like [`open_index`], for an answer that says itself what the index misses.
pub(crate) fn find_index(config: &Config, need: &Need) -> Result<Opened, Refusal> {
    open_current(config, need, &mut |line| {
        if let Line::Note(line) = line {
            note(line);
        }
    })
    .map_err(|problem| Refusal(problem.to_string()))
}

/// Notes when a recipe ran last. Nobody misses it if that fails.
pub(crate) fn remember_run(config: &Config, recipe: &str) {
    if !config.recipe_recency {
        return;
    }
    let recorded =
        codemap_db::open(&config.database).and_then(|mut db| record_run(&mut db, recipe));
    if let Err(error) = recorded {
        note(format!("[recency] write failed: {}", errors::message(&error)));
    }
}
