//! What a server remembers of its last look, so that the next question only has to
//! compare times. See "A question to a server" in `README.md`.

use std::env;
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use codemap_db::rusqlite::{self, Connection};
use codemap_disk::{Clock, Remembered, noting};
use codemap_project::{Config, git, state};

use crate::Problem;
use crate::open::{Need, open};

/// To measure it there.
const ALSO_ON_WINDOWS: &str = "CODEMAP_REMEMBER";

/// Nothing is written: after a restart, the first question looks.
#[derive(Debug, Default)]
pub struct Memory(Mutex<Option<Arc<Moment>>>);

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
        // Several questions compare side by side, and nobody waits.
        let known = self.0.lock().unwrap_or_else(PoisonError::into_inner).clone();
        if let Some(moment) = known
            && moment.config == settings
            && (moment.churn || !need.churn)
            && let Some(db) = moment.recall(config)
        {
            return Ok(Some(current((db, moment.commit.clone()), Some(moment))));
        }
        let names_in_state_dir = state::names_of_others(&config.root, &config.state_dir);
        let clock = Clock::read(&state::passing_file(&config.state_dir));
        let (seen, mut notes) = noting(look);
        let Some((db, commit)) = seen? else { return Ok(None) };
        notes.forget(&config.state_dir);
        let places = clock.ok().and_then(|clock| Remembered::of(notes, clock));
        let has_same_names =
            names_in_state_dir == state::names_of_others(&config.root, &config.state_dir);
        // A damaged index is for whoever reads it to notice.
        if let Some(places) = places.filter(|_| has_same_names)
            && let Ok(index) = Index::of(&db)
        {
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
            self.0.lock().unwrap_or_else(PoisonError::into_inner).clone_from(&moment);
            return Ok(Some(current((db, commit), moment)));
        }
        Ok(Some(current((db, commit), None)))
    }
}

impl Moment {
    /// The index, if it and everything it depends on is as it was.
    fn recall(&self, config: &Config) -> Option<Connection> {
        // From here on, the index stays as it is for this connection.
        let db = open(&config.database).ok()?;
        let is_same = Index::of(&db).ok()? == self.index
            && state::names_of_others(&config.root, &config.state_dir) == self.names_in_state_dir
            && self.places.is_same();
        is_same.then_some(db)
    }
}
