use std::cell::OnceCell;

use codemap_answers::errors;
use codemap_db::rusqlite::Connection;
use codemap_index::{Freshness, Line, Need, Opened, Part, modules, open_current, open_part};
use codemap_part::{Choice, Files, Question, choose};
use codemap_project::{Config, Refusal};
use codemap_recipes::record_run;
use rustc_hash::FxHashSet;

use crate::output::note;

/// The index for an answer, up to date unless nobody wants that. It can only be
/// read, and shows one moment. The notes about it go to stderr.
pub(crate) fn open_index(config: &Config, need: &Need) -> Result<Connection, Refusal> {
    let Opened { db, freshness } = find_index(config, need)?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    Ok(db)
}

/// Like [`open_index`], for an answer that says itself what the index misses.
pub(crate) fn find_index(config: &Config, need: &Need) -> Result<Opened, Refusal> {
    open_current(config, need, &mut note_line).map_err(|problem| Refusal(problem.to_string()))
}

/// An index that may hold only what one question needs.
pub(crate) struct OpenPart {
    pub(crate) db: Connection,
    /// All files of the project, if the index doesn't hold them.
    pub(crate) project_files: Option<FxHashSet<String>>,
}

/// Like [`open_index`], for a question that perhaps needs only some files. Without
/// a complete index, nobody waits for the others.
pub(crate) fn open_for(
    config: &Config,
    need: &Need,
    question: &Question,
) -> Result<OpenPart, Refusal> {
    let project_files = OnceCell::new();
    let choose = || {
        // A name can be in no file. But a path that leads to none is perhaps one
        // that was deleted, and only a whole index knows what it was.
        let is_enough =
            |part: &Part| !part.files.is_empty() || matches!(question, Question::Mentions(_));
        let part = part_for(config, question)?.filter(is_enough);
        if let Some(part) = &part {
            project_files.get_or_init(|| part.project.clone());
        }
        Ok(part)
    };
    let Opened { db, freshness } = open_part(config, need, &choose, &mut note_line)
        .map_err(|problem| Refusal(problem.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    Ok(OpenPart { db, project_files: project_files.into_inner() })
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
