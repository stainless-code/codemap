//! The index of another commit, whose files were written into a folder of
//! their own. It has no history.

use std::path::Path;

use codemap_db::delete;
use codemap_db::rusqlite::{self, Connection};
use codemap_modules::Moved;
use codemap_project::{Config, find_files_of_commit};

use crate::changes::{find_in_folder, is_new_index_faster};
use crate::copy::why_unusable;
use crate::full::write_new_of_commit;
use crate::inspect::Snapshot;
use crate::run::Problem;
use crate::session::Session;
use crate::start::Start;
use crate::update::{Plan, write_changes};
use crate::{fingerprint, now};

/// What to make an index of.
#[derive(Clone, Copy, Debug)]
pub struct CommitToIndex<'a> {
    /// `root` is the folder with the files of the commit.
    pub config: &'a Config,
    pub commit: &'a str,
    /// Lead what is installed for the project into the folder.
    pub moved: &'a [Moved],
    /// The top of the repository, and where the files of the commit are.
    pub tops: [&'a Path; 2],
}

/// With a `start`, the copy that it made is already in its place. It is only
/// used if that is faster than reading all files.
pub fn index_commit(target: CommitToIndex, start: Option<Start>) -> Result<(), Problem> {
    let mut report = |_| {};
    let mut session = Session::start(target.config, false, &mut report)?;
    session.is_quiet = true;
    if let Some(start) = start {
        let db = codemap_db::open(&target.config.database)?;
        // Nobody misses it if the computer stops now.
        db.execute_batch("PRAGMA synchronous = OFF")?;
        if let Some(plan) = plan(&db, &target, start)? {
            write_changes(db, target.config, plan, &mut session)?;
            return Ok(());
        }
    }
    delete(&target.config.database)?;
    write_new_of_commit(target, &mut session)?;
    Ok(())
}

/// Nothing if this index is no good start.
fn plan(db: &Connection, target: &CommitToIndex, start: Start) -> rusqlite::Result<Option<Plan>> {
    let CommitToIndex { config, commit, moved, tops: [top, folder] } = *target;
    if why_unusable(db, config)?.is_some() {
        return Ok(None);
    }
    let Start { differing, inputs: before, are_packages_installed, import_folders } = start;
    let listed_at = now();
    let files = find_files_of_commit(config);
    let is_same =
        |path: &str| differing.as_ref().is_some_and(|differing| !differing.files.contains(path));
    let mut changes = find_in_folder(db, config, files.paths, is_same)?;
    changes.import_folders = import_folders;
    if is_new_index_faster(db, changes.paths())? {
        return Ok(None);
    }
    let (inputs, fingerprint) = fingerprint::read(config, &files.known_to_git, None, "");
    let leads_elsewhere = are_packages_installed || !inputs.leads_like(folder, &before, top);
    let snapshot = Snapshot {
        listed_at,
        commit: commit.to_owned(),
        inputs,
        fingerprint,
        stored: None,
        is_moved: leads_elsewhere || differing.is_none(),
        changes,
    };
    let other = differing.map_or_default(|differing| differing.commit);
    Ok(Some(Plan::of_commit(snapshot, moved.to_vec(), other)))
}
