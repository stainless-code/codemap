use std::fmt;
use std::io;
use std::time::{Duration, Instant};

use codemap_db::rusqlite::{self, Connection};
use codemap_modules::Coverage;
use codemap_project::{Config, Refusal};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::database::with_repair;
use crate::draft::Draft;
use crate::full::write_new;
use crate::inspect::{Unusable, look};
use crate::phases::Phase;
use crate::report::{report_coverage, report_end};
use crate::session::Session;
use crate::update::{Plan, write_changes, write_files};
use crate::{Line, open, settings, worktree};

#[derive(Debug)]
pub enum Problem {
    Refusal(Refusal),
    Database(rusqlite::Error),
    Io(io::Error),
}

impl From<Refusal> for Problem {
    fn from(refusal: Refusal) -> Self {
        Self::Refusal(refusal)
    }
}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl From<io::Error> for Problem {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Refusal(refusal) => refusal.fmt(formatter),
            Self::Database(error) => formatter.write_str(&codemap_db::message(error)),
            Self::Io(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for Problem {}

impl Problem {
    /// Without a way out: the index of another worktree isn't ours to replace.
    pub(crate) fn about_a_copy(&self) -> String {
        match self {
            Self::Database(error) => codemap_db::words_of(error),
            problem => problem.to_string(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "IndexMode")]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Full,
    /// Only what has changed.
    Incremental,
    /// Only what an answer needs, in an index that doesn't hold the whole project.
    Scoped,
    /// Only who imports whom, in memory.
    Imports,
}

impl fmt::Display for Mode {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str(match self {
            Self::Full => "full",
            Self::Incremental => "incremental",
            Self::Scoped => "scoped",
            Self::Imports => "imports",
        })
    }
}

/// What a run has done.
pub(crate) struct Indexed {
    pub(crate) mode: Mode,
    /// Files that were read.
    pub(crate) files: usize,
    pub(crate) deleted: usize,
    pub(crate) coverage: Coverage,
}

/// `codemap --full`: a new index, from all files. With `measures`, it says at
/// the end how much each part has cost.
pub fn run_full(
    config: &Config,
    measures: bool,
    report: &mut dyn FnMut(Line),
) -> Result<(), Problem> {
    let started = Instant::now();
    let mut session = Session::start(config, measures, report)?;
    let indexed = with_repair(config, &mut session, |session| {
        if config.database.exists()
            && codemap_db::is_outdated(&codemap_db::open(&config.database)?)?
        {
            session.detail(Unusable::Outdated.reason());
        }
        session.result(REQUESTED);
        write_new(config, &[], session)
    })?;
    end(config, &indexed, started, session)
}

pub(crate) const REQUESTED: &str = "  Full rebuild requested...";

/// `codemap`: brings the index up to date, with a new one if that is faster or
/// if there is no other way.
pub fn run_update(
    config: &Config,
    measures: bool,
    report: &mut dyn FnMut(Line),
) -> Result<(), Problem> {
    let started = Instant::now();
    let mut session = Session::start(config, measures, report)?;
    let indexed = with_repair(config, &mut session, |session| update(config, session))?;
    end(config, &indexed, started, session)
}

fn update(config: &Config, session: &mut Session) -> Result<Indexed, Problem> {
    session.phases.enter(Phase::Look);
    let copy = if open::has_all(config)? { None } else { worktree::start(config, session) };
    let found = find_changes(copy.as_ref().map_or(config, Draft::config))?;
    session.phases.enter(Phase::Other);
    match found {
        Ok((db, config, plan)) => {
            let changes = &plan.snapshot.changes;
            let (changed, deleted) = (changes.changed.len(), changes.deleted.len());
            session.result(format!("  Incremental: {changed} changed, {deleted} deleted"));
            if plan.is_empty() {
                session.result("  Index is up to date");
                session.phases.note_idle();
            }
            let indexed = write_changes(db, &config, plan, session)?;
            copy.map_or(Ok(()), Draft::finish)?;
            Ok(indexed)
        }
        Err(reason) => {
            drop(copy);
            if matches!(reason, Unusable::Outdated) {
                session.detail(reason.reason());
                session.result(REQUESTED);
            } else {
                session.result(reason.reason());
            }
            write_new(config, &[], session)
        }
    }
}

/// `codemap --files`: only these, which are paths below the project.
pub fn run_files(
    config: &Config,
    paths: &[String],
    report: &mut dyn FnMut(Line),
) -> Result<(), Problem> {
    let started = Instant::now();
    let mut session = Session::start(config, false, report)?;
    let indexed = with_repair(config, &mut session, |session| write_files(config, paths, session))?;
    end(config, &indexed, started, session)
}

pub(crate) fn find_changes(
    config: &Config,
) -> rusqlite::Result<Result<(Connection, Config, Plan), Unusable>> {
    if !config.database.exists() {
        return Ok(Err(Unusable::Unknown));
    }
    let db = codemap_db::open(&config.database)?;
    db.busy_timeout(Duration::from_secs(1))?;
    let config = settings::with_stored(&db, config);
    let snapshot = look(&db, &config)?;
    Ok(snapshot.map(|snapshot| (db, config, Plan::new(snapshot, false))))
}

fn end(
    config: &Config,
    indexed: &Indexed,
    started: Instant,
    mut session: Session,
) -> Result<(), Problem> {
    if indexed.files > 0 || indexed.mode == Mode::Full {
        report_coverage(&indexed.coverage, &mut session);
    }
    session.report_phases();
    if indexed.mode == Mode::Full {
        open::look_for_next_command(config);
    }
    if indexed.files > 0 || indexed.deleted > 0 || indexed.mode == Mode::Full {
        let db = codemap_db::open_read_only(&config.database)?;
        report_end(&db, indexed, started.elapsed(), &mut session)?;
    }
    Ok(())
}
