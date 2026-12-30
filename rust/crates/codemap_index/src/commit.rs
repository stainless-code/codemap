//! The index of another commit, whose files were written into a folder of
//! their own. It has no history.

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{copy, delete, forget_recorded, meta};
use codemap_modules::{Fingerprint, Moved};
use codemap_project::{Config, find_files_of_commit};

use crate::changes::{Changes, find_in_folder, is_new_index_faster};
use crate::full::write_new_of_commit;
use crate::inspect::Snapshot;
use crate::run::Problem;
use crate::session::Session;
use crate::update::{Plan, write_changes};
use crate::{coverage, fingerprint, now, settings};

/// What to make an index of.
#[derive(Clone, Copy, Debug)]
pub struct CommitToIndex<'a> {
    /// `root` is the folder with the files of the commit. There is no index yet.
    pub config: &'a Config,
    pub commit: &'a str,
    /// Lead what is installed for the project into the folder.
    pub moved: &'a [Moved],
}

/// Starts with a copy of the index of the project, if there is one and if
/// that is faster than reading all files.
pub fn index_commit(target: CommitToIndex, project: &Config) -> Result<(), Problem> {
    let mut report = |_| {};
    let mut session = Session::start(&target.config.state_dir, false, &mut report)?;
    let is_copied = match look_at(&target, project) {
        Ok(Some(start)) => start.finish(&target, &mut session)?,
        // The files alone have all that it takes, whatever is wrong with the index.
        Ok(None) | Err(_) => false,
    };
    if !is_copied {
        delete(&target.config.database)?;
        write_new_of_commit(target, &mut session)?;
    }
    Ok(())
}

/// The index of the project, and how it differs from the commit.
struct Start {
    db: Connection,
    snapshot: Snapshot,
}

fn look_at(target: &CommitToIndex, project: &Config) -> rusqlite::Result<Option<Start>> {
    let CommitToIndex { config, commit, .. } = *target;
    if !project.database.exists() {
        return Ok(None);
    }
    let db = codemap_db::open_read_only(&project.database)?;
    db.execute_batch("BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1;")?;
    if codemap_db::is_outdated(&db)?
        || coverage::state(&db)?.as_deref() != Some("full")
        || settings::have_clones_changed(&db, config)?
    {
        return Ok(None);
    }
    let listed_at = now();
    let files = find_files_of_commit(config);
    let (inputs, fingerprint) = fingerprint::read(config, &files.known_to_git, None, "");
    let stored = stored_fingerprint(&db)?;
    if stored.as_ref().is_none_or(|stored| stored.settings != fingerprint.settings) {
        return Ok(None);
    }
    let changes: Changes = find_in_folder(&db, config, files.paths)?;
    if is_new_index_faster(&db, changes.paths())? {
        return Ok(None);
    }
    let commit = commit.to_owned();
    let snapshot =
        Snapshot { listed_at, commit, inputs, fingerprint, stored, is_moved: true, changes };
    Ok(Some(Start { db, snapshot }))
}

fn stored_fingerprint(db: &Connection) -> rusqlite::Result<Option<Fingerprint>> {
    Ok(meta(db, "index_fingerprint")?.and_then(|text| text.parse().ok()))
}

impl Start {
    /// Whether it went well.
    fn finish(self, target: &CommitToIndex, session: &mut Session) -> Result<bool, Problem> {
        let Self { db: source, snapshot } = self;
        let CommitToIndex { config, moved, .. } = *target;
        let listed_at = meta(&source, "files_listed_at")?;
        if copy(&source, &config.database).is_err() {
            return Ok(false);
        }
        drop(source);
        let db = codemap_db::open(&config.database)?;
        if meta(&db, "files_listed_at")? != listed_at {
            // Somebody has written to the index in between.
            return Ok(false);
        }
        // Nobody misses it if the computer stops now.
        db.execute_batch("PRAGMA synchronous = OFF")?;
        forget_recorded(&db)?;
        write_changes(db, config, Plan::of_commit(snapshot, moved.to_vec()), session)?;
        Ok(true)
    }
}
