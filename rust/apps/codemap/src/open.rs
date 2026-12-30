use std::cell::RefCell;
use std::path::PathBuf;
use std::time::Instant;

use codemap_answers::errors;
use codemap_db::rusqlite::Connection;
use codemap_index::{Choose, Freshness, Line, Need, Opened, Part, open_current, open_part};
use codemap_plan::Plan;
use codemap_project::{Config, Refusal};
use codemap_recipes::{Anchor, Recipe, Resolved, record_run};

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
    let Opened { db, freshness } = open_part(config, need, choose, &mut print_note)
        .map_err(|problem| Refusal(problem.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    Ok(db)
}

/// Like [`open_index`], for a question about nothing but imports. Without a
/// complete index it doesn't make one, but reads the imports of all files.
pub(crate) fn open_imports(config: &Config, need: &Need) -> Result<Connection, Refusal> {
    let Opened { db, freshness } = codemap_index::open_imports(config, need, &mut print_note)
        .map_err(|problem| Refusal(problem.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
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

/// A recipe with its values. An index for it may lack what it doesn't read.
#[derive(Clone, Copy)]
pub(crate) struct Asked<'a> {
    pub(crate) recipe: &'a Recipe,
    pub(crate) values: &'a Resolved,
}

impl Asked<'_> {
    fn choose(self, config: &Config) -> Result<Option<Part>, Refusal> {
        Plan::part_for(config, self.recipe, self.values)
            .map_err(|problem| Refusal(problem.to_string()))
    }
}

/// Like [`open_index`]. Without a complete index, it reads only the files that
/// the recipe needs, if they are enough for its answer.
pub(crate) fn open_index_for(
    config: &Config,
    need: &Need,
    asked: Asked,
) -> Result<Connection, Refusal> {
    let choose = || {
        let part = asked.choose(config)?;
        // An index that holds nothing would say nothing about later questions.
        let is_about_files = asked.recipe.anchor() == Anchor::File;
        Ok(part.filter(|part| !(part.files.is_empty() && is_about_files)))
    };
    open_part_of_index(config, need, &choose)
}

fn print_note(line: Line) {
    if let Line::Note(line) = line {
        note(line);
    }
}

/// An index in memory, also only of the files that a recipe needs. Nothing is
/// written for it.
pub(crate) fn index_in_memory(
    config: &Config,
    need: &Need,
    asked: Option<Asked>,
) -> Result<Connection, Refusal> {
    let asked = asked.filter(|_| !need.churn);
    // The index on the disk doesn't count, not even to choose the files.
    let without_index = Config { database: PathBuf::new(), ..config.clone() };
    let part = asked.map(|asked| asked.choose(&without_index)).transpose()?.flatten();
    if part.is_none() {
        note("Ephemeral: this query needs the full index; indexing the whole project in memory.");
    }
    let told = |problem: codemap_index::Problem| Refusal(problem.to_string());
    let started = Instant::now();
    let (db, files) =
        codemap_index::index_in_memory(config, part.as_ref(), &mut print_note).map_err(told)?;
    note(format!(
        "Ephemeral: indexed {files} file(s) in {}ms in memory; nothing written to the state dir.",
        started.elapsed().as_millis()
    ));
    let freshness = Freshness::read(&db, config).map_err(|error| told(error.into()))?;
    freshness.notes().into_iter().for_each(note);
    Ok(db)
}

/// Like [`open_index`], for an answer that says itself what the index misses.
pub(crate) fn find_index(config: &Config, need: &Need) -> Result<Opened, Refusal> {
    open_current(config, need, &mut print_note).map_err(|problem| Refusal(problem.to_string()))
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
