//! Opens the index for an answer, and brings it up to date first.

use std::path::Path;
use std::time::Instant;

use codemap_db::rusqlite::{self, Connection};
use codemap_project::{Config, Refusal};

use crate::coverage::{self, IndexCoverage};
use crate::freshness::{AutoIndexed, Freshness};
use crate::inspect::{State, inspect};
use crate::phases::Phases;
use crate::run::{Indexed, Problem, write_new};
use crate::{Line, Lock, settings};

const ABSENT: &str = "There is no index. Run `codemap --full`.";
const OUTDATED: &str = "The index is from an older build. Run `codemap --full`.";
const UNFINISHED: &str =
    "The index is not complete, because its first run did not finish. Run `codemap --full`.";

/// What an answer takes from the index.
#[derive(Clone, Copy, Debug)]
pub struct Need<'a> {
    /// Who asks, as the start of a sentence: `This query`, `impact`.
    pub reader: &'a str,
    /// Whether it reads `file_churn`, or `meta`, which says what that is made of.
    pub churn: bool,
    /// `--no-auto-index`: takes the index as it is.
    pub no_update: bool,
}

/// An index to read from. The connection is in a transaction, so everything it
/// reads comes from one moment, also while another program updates the index.
#[derive(Debug)]
pub struct Opened {
    pub db: Connection,
    /// Nothing if the index was already up to date.
    pub freshness: Option<Freshness>,
}

/// Every command and every server opens the index with this.
///
/// Most of the time the index is up to date, and then nobody has to wait for
/// anybody. Otherwise this waits for the lock and runs an update, unless the
/// config or the caller doesn't want that. Then `freshness` has a warning.
pub fn open_current(
    config: &Config,
    need: &Need,
    report: &mut dyn FnMut(Line),
) -> Result<Opened, Problem> {
    if need.no_update || !config.auto_index {
        return open_as_it_is(config, need);
    }
    if config.database.exists() {
        let db = open(&config.database)?;
        if is_complete(&db)? && matches!(state_of(&db, config, need)?, State::Current) {
            return Ok(Opened { db, freshness: None });
        }
    }

    let started = Instant::now();
    let indexed = update(config, need, &mut |line| {
        if let Line::Note(_) = line {
            report(line);
        }
    })?;
    let db = open(&config.database)?;
    let freshness = match indexed {
        None => None,
        Some((mode, files)) => {
            let elapsed_ms = started.elapsed().as_millis().try_into().unwrap_or(u64::MAX);
            let auto_indexed = Some(AutoIndexed { mode, files, elapsed_ms });
            Some(Freshness { auto_indexed, ..Freshness::read(&db, config)? })
        }
    };
    Ok(Opened { db, freshness })
}

/// Nothing if another run has done it in the meantime.
fn update(
    config: &Config,
    need: &Need,
    report: &mut dyn FnMut(Line),
) -> Result<Option<(&'static str, usize)>, Problem> {
    let mut lock = Lock::wait(&config.state_dir, report)?;
    if config.database.exists() {
        let db = open(&config.database)?;
        if is_complete(&db)? && matches!(state_of(&db, config, need)?, State::Current) {
            return Ok(None);
        }
    }
    let Indexed { files, .. } = write_new(config, &mut lock, &mut Phases::start(false)?, report)?;
    Ok(Some(("full", files)))
}

fn state_of(db: &Connection, config: &Config, need: &Need) -> rusqlite::Result<State> {
    inspect(db, &settings::with_stored(db, config), need.churn)
}

fn is_complete(db: &Connection) -> rusqlite::Result<bool> {
    Ok(coverage::state(db)?.is_some_and(|state| state == "full"))
}

fn open_as_it_is(config: &Config, need: &Need) -> Result<Opened, Problem> {
    let refuse = |reason: &str| Err(Refusal(reason.to_owned()).into());
    if !config.database.exists() {
        return refuse(ABSENT);
    }
    let look = || -> rusqlite::Result<_> {
        let db = open(&config.database)?;
        let coverage = IndexCoverage::read(&db)?;
        let problem = if codemap_db::is_outdated(&db)? {
            Some(OUTDATED.to_owned())
        } else if coverage::state(&db)?.is_some() {
            coverage.is_partial().then(|| refuse_partial(&coverage, config, need))
        } else if db.table_exists(None, "files")? {
            Some(UNFINISHED.to_owned())
        } else {
            Some(ABSENT.to_owned())
        };
        if problem.is_some() {
            return Ok((db, problem, None));
        }
        let freshness = if need.no_update {
            Freshness::read(&db, config)?
        } else {
            Freshness::check(&db, config, need.churn, "answers")?
        };
        Ok((db, None, Some(freshness)))
    };
    let (db, problem, freshness) = look().map_err(|error: rusqlite::Error| {
        Refusal(format!(
            "{} could not read the index ({}): {error}. A locked or damaged index cannot answer a whole-index read — retry once it is free, or rebuild it with `codemap --full`.",
            need.reader,
            config.database.display()
        ))
    })?;
    match problem {
        Some(problem) => refuse(&problem),
        None => Ok(Opened { db, freshness }),
    }
}

fn refuse_partial(coverage: &IndexCoverage, config: &Config, need: &Need) -> String {
    let IndexCoverage { indexed_files, include_set_files, .. } = coverage;
    let share = format!("{indexed_files} of {include_set_files} files{}", coverage.scope());
    let reader = need.reader;
    if need.no_update {
        let way_out = if config.auto_index {
            "or drop `--no-auto-index`"
        } else {
            "or turn on `autoIndex` in your codemap config"
        };
        return format!(
            "The index is partial — {share} — and automatic indexing is off, so this run would answer from incomplete data. Run `codemap --full` for a complete index, {way_out}."
        );
    }
    format!(
        "{reader} reads the whole index, but the index is partial — {share} — so the answer would be incomplete. Run `codemap --full` for a complete index."
    )
}

/// In a transaction that has already begun to read.
fn open(database: &Path) -> rusqlite::Result<Connection> {
    let db = codemap_db::open_read_only(database)?;
    db.execute_batch("BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1;")?;
    Ok(db)
}
