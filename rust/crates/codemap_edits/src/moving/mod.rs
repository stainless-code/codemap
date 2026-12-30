//! `codemap move`: gives a file or a folder a new place, and corrects
//! every import.

mod answer;
mod mentions;
mod names;
mod plan;
mod read;

use codemap_project::{Config, paths};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

pub use answer::{ChangedName, LeftAlone, MoveAnswer, MoveSummary, MovedFile};

use crate::Problem;
use crate::answer::Mode;
use crate::apply::{NewPlaces, apply};
use crate::ask::Ask;
use crate::recipe::{modules_after, modules_of};
use mentions::Mentions;
use names::{Found, Names};
use plan::Plan;

#[derive(Clone, Copy, Debug)]
pub struct MoveRequest<'a> {
    pub config: &'a Config,
    /// Both as somebody typed them, from the folder of the project.
    pub from: &'a str,
    pub to: &'a str,
    pub mode: Mode,
}

/// Moves a file, or says what would happen. `db` is an index that knows the files
/// as they are.
pub fn move_files(db: &Connection, request: &MoveRequest) -> Result<MoveAnswer, Problem> {
    let MoveRequest { config, from, to, mode } = *request;
    let _moment = db.is_autocommit().then(|| db.unchecked_transaction()).transpose()?;
    let ask = Ask::new(db);
    let root = paths::canonical(&config.root);
    let plan = Plan::of(&ask, config, from, to)?;
    let (before, after) = (modules_of(config), modules_after(config, plan.planned(&root)));
    let names = Names { ask: &ask, root: &root, plan: &plan, before: &before, after: &after };
    let Found { rows, mut changed, mut left_alone, known } = names.find();
    let mentions =
        Mentions { ask: &ask, config, root: &root, plan: &plan, before: &before, known: &known };
    left_alone.extend(mentions.find()?);
    left_alone.extend(plan.stays.iter().cloned());
    ask.finish()?;
    changed.sort_unstable();
    left_alone.sort_unstable();
    left_alone.dedup();

    let places = NewPlaces {
        files: &plan.files,
        emptied: &plan.emptied,
        folder: plan.is_new_spelling.then_some((&plan.from, &plan.to)),
    };
    let done = apply(Some(db), &config.root, &rows, places, mode, &|_| Ok(()));
    let done = done.map_err(|problem| match problem {
        Problem::Refused(why) => Problem::Refused(why.replacen("codemap apply", "codemap move", 1)),
        Problem::Index(error) => Problem::Index(error),
    })?;
    let files: FxHashSet<&str> = changed.iter().map(|name| name.file_path.as_str()).collect();
    let summary = MoveSummary {
        files_moved: plan.files.len(),
        files_changed: files.len(),
        names_changed: changed.len(),
        left_alone: left_alone.len(),
        conflicts: done.conflicts.len(),
    };
    Ok(MoveAnswer {
        mode,
        applied: done.applied,
        moved: plan.files,
        changed,
        left_alone,
        conflicts: done.conflicts,
        summary,
    })
}
