//! `codemap move`: gives a file or a folder a new place, and corrects
//! every import.

mod answer;
mod mentions;
mod names;
mod plan;
mod python;
mod read;
mod symbol;

use codemap_project::{Config, fold, paths};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

pub use answer::{ChangedName, LeftAlone, MoveAnswer, MoveSummary, MovedFile};

use crate::Problem;
use crate::answer::Mode;
use crate::apply::{NewPlaces, apply};
use crate::ask::Ask;
use crate::commit::{check_is_clean, check_nothing_is_staged};
use crate::recipe::{modules_after, modules_of};
use mentions::Mentions;
use names::{Found, Names};
use plan::Plan;
use python::Python;

#[derive(Clone, Copy, Debug)]
pub struct MoveRequest<'a> {
    pub config: &'a Config,
    /// Both as somebody typed them, from the folder of the project.
    pub from: &'a str,
    pub to: &'a str,
    pub mode: Mode,
    /// `--commit`: files with changes of somebody else are refused.
    pub commits: bool,
    /// `--keep-export`: the old file still exports a symbol that moved.
    pub keeps_export: bool,
}

/// Moves a file, a folder or a symbol, or says what would happen. `db` is an index that knows the files
/// as they are.
pub fn move_files(db: &Connection, request: &MoveRequest) -> Result<MoveAnswer, Problem> {
    let MoveRequest { config, from, to, mode, commits, keeps_export } = *request;
    if let Some((file, symbols)) = symbol::split(config, from) {
        return symbol::move_symbols(db, request, file, &symbols);
    }
    if keeps_export {
        return plan::refuse("--keep-export is for a symbol, such as src/a.ts#name.");
    }
    let _moment = db.is_autocommit().then(|| db.unchecked_transaction()).transpose()?;
    let ask = Ask::new(db);
    let root = paths::canonical(&config.root);
    let plan = Plan::of(&ask, config, from, to)?;
    let (before, after) = (modules_of(config), modules_after(config, plan.planned(&root)));
    let names = Names { ask: &ask, root: &root, plan: &plan, before: &before, after: &after };
    let Found { mut rows, mut changed, mut left_alone, known, lost } = names.find();
    left_alone.extend(names.no_longer_given());
    let python = Python::new(&ask, config, &root, &plan)?;
    let python = python.map(|python| python.find(&ask)).transpose()?.unwrap_or_default();
    rows.extend(python.rows);
    changed.extend(python.changed);
    left_alone.extend(python.left_alone);
    let mentions = Mentions {
        ask: &ask,
        config,
        root: &root,
        plan: &plan,
        before: &before,
        after: &after,
        known: &known,
        lost: &lost,
        python: &python.lost,
    };
    left_alone.extend(mentions.find()?);
    left_alone.extend(plan.named.iter().cloned());
    ask.finish()?;
    changed.sort_unstable();
    left_alone.sort_unstable();
    left_alone.dedup();

    let places = NewPlaces {
        files: &plan.files,
        emptied: &plan.emptied,
        folder: plan.is_new_spelling.then_some((&plan.from, &plan.to)),
    };
    let before_write = |files: &[&str]| {
        if !commits {
            return Ok(());
        }
        if plan.files.iter().any(|file| fold(&file.from) == fold(&file.to)) {
            check_nothing_is_staged(&config.root)?;
        }
        check_is_clean(&config.root, files, &FxHashSet::default(), mode)
    };
    let done = apply(Some(db), &config.root, &rows, places, mode, &before_write)
        .map_err(|problem| problem.of_command("codemap apply", "codemap move"))?;
    let files: FxHashSet<&str> = changed.iter().map(|name| name.file_path.as_str()).collect();
    let summary = MoveSummary {
        files_moved: plan.files.len(),
        symbols_moved: 0,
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
