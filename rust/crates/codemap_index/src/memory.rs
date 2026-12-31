//! What a server remembers of its last look, so that the next question only has to
//! compare times. See "A question to a server" in `README.md`.

use std::env;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_disk::{Clock, Folders, Notes, Remembered, noting};
use codemap_project::{Config, git, paths, state};
use serde::{Deserialize, Serialize};

use crate::Problem;
use crate::hand_over::HandOver;
use crate::inspect::OfGit;
use crate::on_disk;
use crate::open::{Need, open};
use crate::read::modified;

/// To measure it there.
const ALSO_ON_WINDOWS: &str = "CODEMAP_REMEMBER";

/// The first question goes by what lies on the disk, see `on_disk.rs`.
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
    /// Whether somebody has looked for one on the disk.
    has_loaded: bool,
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
pub(crate) struct Moment {
    /// See [`settings_text`].
    pub(crate) config: String,
    pub(crate) seen: UpToDate,
    pub(crate) names_in_state_dir: Vec<String>,
    /// Everything else that the look depended on.
    pub(crate) places: Remembered,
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
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct Index {
    meta: Vec<(String, String)>,
    files: (i64, Option<i64>),
}

impl Index {
    pub(crate) fn of(db: &Connection) -> rusqlite::Result<Self> {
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

/// How it was before a look.
#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct Before {
    names_in_state_dir: Vec<String>,
    /// Nothing if the disk doesn't say.
    clock: Option<Clock>,
}

/// An index for which a look has found nothing to do.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct UpToDate {
    pub(crate) index: Index,
    /// `""` without one.
    pub(crate) commit: String,
    /// Whether that includes the churn.
    pub(crate) churn: bool,
    pub(crate) git: OfGit,
}

/// All settings, but not when somebody has read them.
pub(crate) fn settings_text(config: &Config) -> String {
    format!("{:?}", Config { loaded_at: 0, ..config.clone() })
}

impl Before {
    pub(crate) fn now(config: &Config) -> Self {
        Self {
            names_in_state_dir: state::names_of_others(&config.root, &config.state_dir),
            clock: Clock::read(&state::passing_file(&config.state_dir)).ok(),
        }
    }

    /// Nothing if anything that the look depended on may have changed since.
    pub(crate) fn remember(
        self,
        mut notes: Notes,
        seen: UpToDate,
        config: &Config,
    ) -> Option<Moment> {
        let Self { names_in_state_dir, clock } = self;
        notes.forget(&config.state_dir);
        let places = Remembered::of(notes, clock?)?;
        let is_same = names_in_state_dir == state::names_of_others(&config.root, &config.state_dir);
        is_same.then(|| Moment::new(settings_text(config), seen, names_in_state_dir, places))
    }
}

/// There, nothing tells a file from another one with the same times.
pub(crate) fn is_possible_here() -> bool {
    !cfg!(windows) || env::var_os(ALSO_ON_WINDOWS).is_some()
}

impl Memory {
    /// The index if nothing has changed since the last look. Otherwise it is up to
    /// `look`, which says whether the index is up to date.
    pub(crate) fn recall_or(
        &self,
        config: &Config,
        need: &Need,
        look: impl FnOnce(Option<&Moment>) -> Result<Option<Seen>, Problem>,
    ) -> Result<Option<Current>, Problem> {
        let current = |db, commit, moment| Current { db, commit, files: KnownFiles(moment) };
        if !is_possible_here() {
            return Ok(look(None)?.map(|seen| current(seen.db, seen.commit, None)));
        }
        let settings = settings_text(config);
        let arrived = self.begun.load(Ordering::SeqCst);
        let mut last = self.last();
        if !last.has_loaded {
            last.has_loaded = true;
            last.moment = on_disk::load(config).map(Arc::new);
        }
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
                return Ok(Some(current(db, moment.seen.commit.clone(), known)));
            }
        }
        let number = self.begun.fetch_add(1, Ordering::SeqCst) + 1;
        let found =
            |churn, is_current| Some(Found { number, config: settings.clone(), churn, is_current });
        if let Some(moment) = &known
            && moment.config == settings
            && (moment.seen.churn || !need.churn)
            && let Some(db) = moment.open(config)
        {
            let changed = moment.places.changed();
            if changed.is_empty() {
                last.found = found(moment.seen.churn, true);
                return Ok(Some(current(db, moment.seen.commit.clone(), known)));
            }
            // The run that follows looks for itself.
            if has_another_time(&db, config, &changed).unwrap_or(false) {
                last.found = found(false, false);
                return Ok(None);
            }
        }
        let before = Before::now(config);
        let (seen, notes) = noting(|| look(known.as_deref()));
        let Some(Seen { db, commit, git }) = seen? else {
            last.found = found(need.churn, false);
            return Ok(None);
        };
        // A damaged index is for whoever reads it to notice.
        let moment = Index::of(&db).ok().and_then(|index| {
            let seen = UpToDate { index, commit: commit.clone(), churn: need.churn, git };
            before.remember(notes, seen, config).map(Arc::new)
        });
        if let Some(moment) = &moment {
            last.found = found(need.churn, true);
            last.moment = Some(Arc::clone(moment));
        }
        drop(last);
        if let Some(moment) = &moment {
            on_disk::save(config, moment);
        }
        Ok(Some(current(db, commit, moment)))
    }

    fn last(&self) -> MutexGuard<'_, Last> {
        self.last.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// What a run has looked at, from the program that this server has started with
    /// `config`. Nothing in it is believed that the disk doesn't say, too: each path
    /// has to be older than the look.
    pub fn take_over(&self, config: &Config, handed: &str) {
        if let Some((before, notes, seen)) = HandOver::read(handed)
            && let Some(moment) = before.remember(notes, seen, config)
        {
            let mut last = self.last();
            (last.moment, last.found) = (Some(Arc::new(moment)), None);
        }
    }

    /// A run had nothing to do, although a file has another time: somebody wrote it as
    /// it was. The next question has to look, or it would start such a run again.
    pub fn forget(&self) {
        let mut last = self.last();
        (last.moment, last.found) = (None, None);
    }
}

/// What a look has found, if there is nothing to do.
pub(crate) struct Seen {
    pub(crate) db: Connection,
    pub(crate) commit: String,
    pub(crate) git: OfGit,
}

impl Moment {
    pub(crate) const fn new(
        config: String,
        seen: UpToDate,
        names_in_state_dir: Vec<String>,
        places: Remembered,
    ) -> Self {
        Self { config, seen, names_in_state_dir, places, files: OnceLock::new() }
    }

    /// The index, if a look would find nothing to do now either.
    pub(crate) fn recall(&self, config: &Config, need: &Need) -> Option<Connection> {
        let db = if self.seen.churn || !need.churn { self.open(config) } else { None }?;
        self.places.is_same().then_some(db)
    }

    /// Those that a look with these settings can go by. If Git lists nothing in other
    /// folders now, one that nobody has read may count.
    pub(crate) fn folders(&self, config: &Config, closed: &[String]) -> Option<Folders<'_>> {
        let is_usable = !self.places.has_left_out()
            && self.seen.git.closed == closed
            && self.config == settings_text(config);
        is_usable.then(|| self.places.folders())
    }

    /// The files that Git would name for its settings now, too.
    pub(crate) fn settings_of_git(&self) -> Option<&[PathBuf]> {
        self.seen.git.settings.as_deref().filter(|files| self.places.are_same(files))
    }

    /// The index, if it is as it was. Whether the files are, `places` says.
    fn open(&self, config: &Config) -> Option<Connection> {
        // From here on, the index stays as it is for this connection.
        let db = open(&config.database).ok()?;
        let is_same = Index::of(&db).ok()? == self.seen.index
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
