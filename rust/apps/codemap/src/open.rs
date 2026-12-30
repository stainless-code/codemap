use std::cell::RefCell;
use std::time::Instant;

use codemap_answers::errors;
use codemap_db::rusqlite::Connection;
use codemap_index::{
    Freshness, Line, Need, Opened, Part, modules, open_current, open_links, open_part,
};
use codemap_part::{Choice, Files, Question, choose};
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

/// An index in memory, of some files if that is enough. Nothing is written for it.
pub(crate) fn index_in_memory(
    config: &Config,
    need: &Need,
    question: &Question,
) -> Result<Connection, Refusal> {
    let started = Instant::now();
    // Only a whole index has churn.
    let part = if need.churn { None } else { part_for(config, question)? };
    if part.is_none() {
        note("Ephemeral: this query needs the full index; indexing the whole project in memory.");
    }
    let (db, files) = codemap_index::index_in_memory(config, part.as_ref(), &mut note_line)
        .map_err(|problem| Refusal(problem.to_string()))?;
    note(format!(
        "Ephemeral: indexed {files} file(s) in {}ms in memory; nothing written to the state dir.",
        started.elapsed().as_millis()
    ));
    if part.is_some() {
        let freshness = Freshness::read(&db, config);
        let freshness = freshness.map_err(|error| Refusal(errors::message(&error)))?;
        freshness.notes().iter().for_each(note);
    }
    Ok(db)
}

/// Like [`open_index`], for an answer that says itself what the index misses.
pub(crate) fn find_index(config: &Config, need: &Need) -> Result<Opened, Refusal> {
    open_current(config, need, &mut note_line).map_err(|problem| Refusal(problem.to_string()))
}

/// Like [`open_index`], for a question about nothing but imports. Without a
/// complete index it doesn't make one, but reads the imports of all files.
pub(crate) fn open_imports(config: &Config, need: &Need) -> Result<Connection, Refusal> {
    let opened = open_links(config, need, &mut note_line);
    let Opened { db, freshness } = opened.map_err(|problem| Refusal(problem.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    Ok(db)
}

/// Like [`open_index`], for a question that perhaps needs only some files. Without
/// a complete index, nobody waits for the others.
pub(crate) fn open_for(
    config: &Config,
    need: &Need,
    question: &Question,
) -> Result<Connection, Refusal> {
    // A name can be in no file. But a path that leads to none is perhaps one that
    // was deleted, and only a whole index knows what it was.
    let is_enough =
        |part: &Part| !part.files.is_empty() || matches!(question, Question::Mentions(_));
    let choose = || Ok(part_for(config, question)?.filter(is_enough));
    let Opened { db, freshness } = open_part(config, need, &choose, &mut note_line)
        .map_err(|problem| Refusal(problem.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    Ok(db)
}

/// Nothing if the question needs the whole project.
pub(crate) fn part_for(config: &Config, question: &Question) -> Result<Option<Part>, Refusal> {
    let Choice { files, project, anchors, .. } = choose(config, &modules(config), question)?;
    Ok(match files {
        Files::Only(files) => Some(Part { files, anchors, project: project.into_iter().collect() }),
        Files::All(_) => None,
    })
}

pub(crate) fn note_line(line: Line) {
    if let Line::Note(line) = line {
        note(line);
    }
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
