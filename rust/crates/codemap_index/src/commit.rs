//! The index of another commit, whose files were written into a folder of
//! their own. It has no history.

use std::path::Path;
use std::sync::Arc;
use std::{fs, io};

use codemap_db::delete;
use codemap_db::rusqlite::{self, Connection};
use codemap_modules::{ImportFolders, Moved, ResolverInputs};
use codemap_project::{Config, find_files_of_commit};

use crate::changes::{find_in_folder, is_new_index_faster};
use crate::copy::why_unusable;
use crate::full::write_new_of_commit;
use crate::inspect::Snapshot;
use crate::run::Problem;
use crate::session::Session;
use crate::start::{Differing, Source, Start};
use crate::update::{Plan, write_changes};
use crate::{fingerprint, now};

/// What to make an index of.
#[derive(Clone, Copy, Debug)]
pub struct CommitToIndex<'a> {
    /// `root` is the folder with the files of the commit, a real path.
    pub config: &'a Config,
    pub commit: &'a str,
    /// Lead what is installed for the project into the folder.
    pub moved: &'a [Moved],
    /// The top of the repository, and where the files of the commit are.
    pub tops: [&'a Path; 2],
}

/// Says whether there is an index now: without one, it takes all files of the
/// commit on the disk.
///
/// With a `start`, the copy that it made is already in its place. It is only
/// used if that is faster than reading all files.
pub fn index_commit(target: CommitToIndex, start: Option<Start>) -> Result<bool, Problem> {
    let mut report = |_| {};
    let mut session = Session::start(target.config, false, &mut report)?;
    session.is_quiet = true;
    let leaves_out_files = start.as_ref().is_some_and(Start::leaves_out_files);
    if let Some(start) = start
        && follow(&target, start, &mut session)?
    {
        return Ok(true);
    }
    delete(&target.config.database)?;
    if !leaves_out_files {
        write_new_of_commit(target, &mut session)?;
    }
    Ok(!leaves_out_files)
}

/// Lets the copy follow the commit, if it is a good start.
fn follow(target: &CommitToIndex, start: Start, session: &mut Session) -> Result<bool, Problem> {
    let Start { project, differing, before } = start;
    let differing = differing.map(Arc::new);
    let follow = || {
        let db = codemap_db::open(&target.config.database)?;
        // Nobody reads it yet, and nobody misses it if the computer stops now. So
        // it needs no log, which would write every page twice.
        db.execute_batch("PRAGMA synchronous = OFF; PRAGMA journal_mode = OFF;")?;
        // As much as SQLite can take. `ReadAhead` brings it into memory.
        db.execute_batch("PRAGMA mmap_size = 2147418112;")?;
        let Some(plan) = plan(&db, target, differing.as_deref(), before)? else {
            return Ok(false);
        };
        write_changes(db, target.config, plan, session)?;
        Ok(true)
    };
    let Some(differing) = &differing else { return follow() };
    let source = Source { project, commit: target.commit.to_owned() };
    match differing.unwritten(&target.config.root, source) {
        Some(files) => codemap_disk::beside(Arc::new(files), follow),
        // The disk can't hold these files side by side.
        None => Ok(false),
    }
}

/// What the project says about its imports.
#[derive(Debug)]
pub(crate) struct Before {
    /// What decided where they lead.
    pub(crate) inputs: ResolverInputs,
    /// The index didn't follow an install yet.
    pub(crate) are_packages_installed: bool,
    pub(crate) import_folders: ImportFolders,
}

/// Nothing if this index is no good start.
fn plan(
    db: &Connection,
    target: &CommitToIndex,
    differing: Option<&Differing>,
    before: Before,
) -> rusqlite::Result<Option<Plan>> {
    let CommitToIndex { config, commit, moved, tops: [top, folder] } = *target;
    if why_unusable(db, config)?.is_some() {
        return Ok(None);
    }
    let listed_at = now();
    let files = find_files_of_commit(config);
    let has_same = |path: &str| differing.is_some_and(|differing| differing.has_same(path));
    let mut changes = find_in_folder(db, config, files.paths, has_same)?;
    changes.import_folders = before.import_folders;
    if is_new_index_faster(db, changes.paths())? {
        return Ok(None);
    }
    let (inputs, fingerprint) = fingerprint::read(config, &files.known_to_git, None, "");
    let snapshot = Snapshot {
        listed_at,
        commit: commit.to_owned(),
        is_moved: differing.is_none()
            || before.are_packages_installed
            || !inputs.leads_like(folder, &before.inputs, top),
        inputs,
        fingerprint,
        stored: None,
        changes,
    };
    let other = differing.map_or_default(|differing| differing.commit.clone());
    Ok(Some(Plan::of_commit(snapshot, moved.to_vec(), other)))
}

/// Files that the index already knew, and that have to be read again after all.
pub(crate) fn write_down(root: &Path, paths: &[String]) -> io::Result<()> {
    for file in paths.iter().map(|path| root.join(path)) {
        if !file.exists() {
            let bytes = codemap_disk::read(&file)?;
            if let Some(folder) = file.parent() {
                fs::create_dir_all(folder)?;
            }
            fs::write(&file, bytes)?;
        }
    }
    Ok(())
}
