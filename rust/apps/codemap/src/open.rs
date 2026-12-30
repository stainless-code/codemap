use std::cell::RefCell;
use std::time::Instant;

use codemap_answers::errors;
use codemap_db::rusqlite::Connection;
use codemap_index::{Choose, Freshness, Line, Need, Opened, open_current, open_part};
use codemap_project::{Config, Refusal};
use codemap_recipes::record_run;

use crate::output::note;

/// The index for an answer, up to date unless nobody wants that. It can only be
/// read, and shows one moment. The notes about it go to stderr.
pub(crate) fn open_index(config: &Config, need: &Need) -> Result<Connection, Refusal> {
    open_index_again(config, need, &Said::default())
}

/// Like [`open_index`], for an answer that opens it more than once.
pub(crate) fn open_index_again(
    config: &Config,
    need: &Need,
    said: &Said,
) -> Result<Connection, Refusal> {
    let Opened { db, freshness } = find_index(config, need)?;
    said.note_all(freshness.iter().flat_map(Freshness::notes));
    Ok(db)
}

/// Like [`open_index`], for a question that needs only some files as long as
/// there is no complete index.
pub(crate) fn open_part_of_index(
    config: &Config,
    need: &Need,
    choose: Choose,
) -> Result<Connection, Refusal> {
    let Opened { db, freshness } = open_part(config, need, choose, &mut note_line)
        .map_err(|problem| Refusal(problem.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    Ok(db)
}

fn note_line(line: Line) {
    if let Line::Note(line) = line {
        note(line);
    }
}

/// What stands on stderr already, and isn't said again.
#[derive(Default)]
pub(crate) struct Said(RefCell<Vec<String>>);

impl Said {
    pub(crate) fn note_all(&self, lines: impl IntoIterator<Item = String>) {
        let mut said = self.0.borrow_mut();
        for line in lines {
            if !said.contains(&line) {
                note(&line);
                said.push(line);
            }
        }
    }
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
    open_current(config, need, &mut note_line).map_err(|problem| Refusal(problem.to_string()))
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
