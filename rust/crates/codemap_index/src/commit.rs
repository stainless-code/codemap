//! The index of another commit, whose files were written into a folder of
//! their own. It has no history.

use codemap_db::delete;
use codemap_db::rusqlite::{self, Connection};
use codemap_modules::Moved;
use codemap_project::{Config, find_files_of_commit};

use crate::changes::{find_in_folder, is_new_index_faster};
use crate::copy::{copy, why_unusable};
use crate::full::write_new_of_commit;
use crate::inspect::Snapshot;
use crate::open::open;
use crate::run::Problem;
use crate::session::Session;
use crate::update::{Plan, write_changes};
use crate::{fingerprint, now};

/// What to make an index of.
#[derive(Clone, Copy, Debug)]
pub struct CommitToIndex<'a> {
    /// `root` is the folder with the files of the commit. There is no index yet.
    pub config: &'a Config,
    pub commit: &'a str,
    /// Lead what is installed for the project into the folder.
    pub moved: &'a [Moved],
}

/// How often to look again, if another program writes to the index of the
/// project between the look and the copy.
const TRIES: usize = 3;

/// Starts with a copy of the index of the project, if there is one and if
/// that is faster than reading all files.
pub fn index_commit(target: CommitToIndex, project: &Config) -> Result<(), Problem> {
    let mut report = |_| {};
    let mut session = Session::start(target.config, false, &mut report)?;
    session.is_quiet = true;
    // The files alone have all that it takes, whatever is wrong with the other
    // index.
    if let Some(snapshot) = start_with_copy(&target, project).ok().flatten() {
        let db = codemap_db::open(&target.config.database)?;
        // Nobody misses it if the computer stops now.
        db.execute_batch("PRAGMA synchronous = OFF")?;
        let plan = Plan::of_commit(snapshot, target.moved.to_vec());
        write_changes(db, target.config, plan, &mut session)?;
    } else {
        delete(&target.config.database)?;
        write_new_of_commit(target, &mut session)?;
    }
    Ok(())
}

/// Copies the index of the project, and says how the commit differs from it.
/// What is written to that index after the look would stay in the copy for good.
fn start_with_copy(target: &CommitToIndex, project: &Config) -> Result<Option<Snapshot>, Problem> {
    if !project.database.exists() {
        return Ok(None);
    }
    for _ in 0..TRIES {
        let db = open(&project.database)?;
        let Some(snapshot) = look(&db, target)? else { return Ok(None) };
        if copy(&db, &target.config.database, None)? {
            let copy = codemap_db::open(&target.config.database)?;
            copy.execute_batch(
                "DELETE FROM file_churn;
                 DELETE FROM meta WHERE key LIKE 'churn_%' OR key = 'import_folders';",
            )?;
            return Ok(Some(snapshot));
        }
    }
    Ok(None)
}

/// Nothing if this index is no good start.
fn look(db: &Connection, target: &CommitToIndex) -> rusqlite::Result<Option<Snapshot>> {
    let CommitToIndex { config, commit, .. } = *target;
    if why_unusable(db, config)?.is_some() {
        return Ok(None);
    }
    let listed_at = now();
    let files = find_files_of_commit(config);
    let changes = find_in_folder(db, config, files.paths)?;
    if is_new_index_faster(db, changes.paths())? {
        return Ok(None);
    }
    let (inputs, fingerprint) = fingerprint::read(config, &files.known_to_git, None, "");
    Ok(Some(Snapshot {
        listed_at,
        commit: commit.to_owned(),
        inputs,
        fingerprint,
        stored: None,
        is_moved: true,
        changes,
    }))
}
