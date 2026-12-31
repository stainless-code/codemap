//! What a server remembers of its last look, so that the next question only has to
//! compare times. See "A question to a server" in `README.md`.

use std::env;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_disk::{Clock, Remembered, noting};
use codemap_project::{Config, git, paths, state};

use crate::Problem;
use crate::open::{Need, open};
use crate::read::modified;

/// To measure it there.
const ALSO_ON_WINDOWS: &str = "CODEMAP_REMEMBER";

/// Nothing is written: after a restart, the first question looks.
///
/// Only one question at a time looks or compares. Those that come meanwhile share the
/// next one, because the one that goes on may have missed an edit from before them.
#[derive(Debug, Default)]
pub struct Memory {
    /// How many times somebody has begun to look or to compare.
    begun: AtomicU64,
    last: Mutex<Last>,
}

#[derive(Debug, Default)]
struct Last {
    moment: Option<Arc<Moment>>,
    found: Option<Found>,
}

/// What a look or a comparison has found.
#[derive(Debug)]
struct Found {
    /// Counted from the first one.
    number: u64,
    config: String,
    churn: bool,
    /// Whether the index was up to date, as in the last moment.
    is_current: bool,
}

impl Found {
    /// Whether it began after a question for which `arrived` had begun, and says what
    /// that question would find.
    fn counts_for(&self, arrived: u64, config: &str, needs_churn: bool) -> bool {
        // An index that is behind without the churn is behind with it, too.
        let has_same_need =
            if self.is_current { self.churn || !needs_churn } else { !self.churn || needs_churn };
        self.number > arrived && self.config == config && has_same_need
    }
}

/// A moment in which the index was up to date.
#[derive(Debug)]
struct Moment {
    /// All settings, as a text.
    config: String,
    /// Whether that includes the churn.
    churn: bool,
    /// `""` without one.
    commit: String,
    index: Index,
    names_in_state_dir: Vec<String>,
    /// Everything else that the look depended on.
    places: Remembered,
    /// What Git lists, once somebody has asked. Nothing without a repository.
    files: OnceLock<Option<Vec<String>>>,
}

/// An index that is up to date.
#[derive(Debug)]
pub struct Current {
    pub db: Connection,
    /// The one that is checked out, `""` without one.
    pub commit: String,
    pub files: KnownFiles,
}

/// The files that Git lists, for questions that read them. A server asks Git only
/// once, as long as nothing changes.
#[derive(Clone, Debug, Default)]
pub struct KnownFiles(Option<Arc<Moment>>);

impl KnownFiles {
    /// Nothing if nobody remembers them, or without a repository.
    pub fn get(&self, config: &Config) -> Option<&[String]> {
        let list = || Some(git::list_files(&config.root, &[]).ok()??.into_iter().collect());
        let moment = self.0.as_ref().filter(|moment| !moment.places.has_left_out())?;
        moment.files.get_or_init(list).as_deref()
    }
}

/// What tells one state of the index from another. Every run changes some of it.
#[derive(Debug, PartialEq, Eq)]
struct Index {
    meta: Vec<(String, String)>,
    files: (i64, Option<i64>),
}

impl Index {
    fn of(db: &Connection) -> rusqlite::Result<Self> {
        // This one is long, and never the only one that changes.
        let meta = "SELECT key, value FROM meta WHERE key <> 'import_folders' ORDER BY key";
        let files = "SELECT count(*), max(indexed_at) FROM files";
        Ok(Self {
            meta: db
                .prepare_cached(meta)?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<_, _>>()?,
            files: db.query_row(files, [], |row| Ok((row.get(0)?, row.get(1)?)))?,
        })
    }
}

impl Memory {
    /// The index if nothing has changed since the last look. Otherwise it is up to
    /// `look`, which says whether the index is up to date.
    pub(crate) fn recall_or(
        &self,
        config: &Config,
        need: &Need,
        look: impl FnOnce() -> Result<Option<(Connection, String)>, Problem>,
    ) -> Result<Option<Current>, Problem> {
        let current = |(db, commit), moment| Current { db, commit, files: KnownFiles(moment) };
        // There, nothing tells a file from another one with the same times.
        if cfg!(windows) && env::var_os(ALSO_ON_WINDOWS).is_none() {
            return Ok(look()?.map(|seen| current(seen, None)));
        }
        let settings = format!("{config:?}");
        let arrived = self.begun.load(Ordering::SeqCst);
        let mut last = self.last();
        let known = last.moment.clone();
        if let Some(found) = &last.found
            && found.counts_for(arrived, &settings, need.churn)
        {
            if !found.is_current {
                return Ok(None);
            }
            if let Some(moment) = &known
                && let Some(db) = moment.open(config)
            {
                return Ok(Some(current((db, moment.commit.clone()), known)));
            }
        }
        let number = self.begun.fetch_add(1, Ordering::SeqCst) + 1;
        let found =
            |churn, is_current| Some(Found { number, config: settings.clone(), churn, is_current });
        if let Some(moment) = known
            && moment.config == settings
            && (moment.churn || !need.churn)
            && let Some(db) = moment.open(config)
        {
            let changed = moment.places.changed();
            if changed.is_empty() {
                last.found = found(moment.churn, true);
                return Ok(Some(current((db, moment.commit.clone()), Some(moment))));
            }
            // The run that follows looks for itself.
            if has_another_time(&db, config, &changed).unwrap_or(false) {
                last.found = found(false, false);
                return Ok(None);
            }
        }
        let names_in_state_dir = state::names_of_others(&config.root, &config.state_dir);
        let clock = Clock::read(&state::passing_file(&config.state_dir));
        let (seen, mut notes) = noting(look);
        let Some((db, commit)) = seen? else {
            last.found = found(need.churn, false);
            return Ok(None);
        };
        notes.forget(&config.state_dir);
        let places = clock.ok().and_then(|clock| Remembered::of(notes, clock));
        let has_same_names =
            names_in_state_dir == state::names_of_others(&config.root, &config.state_dir);
        // A damaged index is for whoever reads it to notice.
        if let Some(places) = places.filter(|_| has_same_names)
            && let Ok(index) = Index::of(&db)
        {
            last.found = found(need.churn, true);
            let moment = Moment {
                config: settings,
                churn: need.churn,
                commit: commit.clone(),
                index,
                names_in_state_dir,
                places,
                files: OnceLock::new(),
            };
            let moment = Some(Arc::new(moment));
            last.moment.clone_from(&moment);
            drop(last);
            return Ok(Some(current((db, commit), moment)));
        }
        Ok(Some(current((db, commit), None)))
    }

    fn last(&self) -> MutexGuard<'_, Last> {
        self.last.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A run had nothing to do, although a file has another time: somebody wrote it as
    /// it was. The next question has to look, or it would start such a run again.
    pub fn forget(&self) {
        *self.last() = Last::default();
    }
}

impl Moment {
    /// The index, if it is as it was. Whether the files are, `places` says.
    fn open(&self, config: &Config) -> Option<Connection> {
        // From here on, the index stays as it is for this connection.
        let db = open(&config.database).ok()?;
        let is_same = Index::of(&db).ok()? == self.index
            && state::names_of_others(&config.root, &config.state_dir) == self.names_in_state_dir;
        is_same.then_some(db)
    }
}

/// Whether the index knows one of these files as it was before. Then it takes a run,
/// and nobody has to look at the whole project to find that out.
fn has_another_time(db: &Connection, config: &Config, paths: &[&Path]) -> rusqlite::Result<bool> {
    let mut find = db.prepare_cached("SELECT last_modified FROM files WHERE path = ?")?;
    for path in paths {
        let Some(name) = paths::below(&config.root, path) else { continue };
        let known: Option<i64> = find.query_row([name], |row| row.get(0)).optional()?;
        let now = || codemap_disk::symlink_metadata(path).ok().map(|found| modified(&found));
        if known.is_some_and(|known| now() != Some(known)) {
            return Ok(true);
        }
    }
    Ok(false)
}
