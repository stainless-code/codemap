//! The index of another commit, whose files were written into a folder of
//! their own. It has no history.

use codemap_db::rusqlite;
use codemap_db::{meta, open_read_only, remove_index};
use codemap_modules::Moved;
use codemap_project::{Config, find_files_of_commit};

use crate::changes::{find_in_folder, is_new_index_faster};
use crate::copy::{copy, why_unusable};
use crate::full::write_new_of_commit;
use crate::inspect::Snapshot;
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

/// Starts with a copy of the index of the project, if there is one and if
/// that is faster than reading all files.
pub fn index_commit(target: CommitToIndex, project: &Config) -> Result<(), Problem> {
    let mut report = |_| {};
    let mut session = Session::start(&target.config.state_dir, false, &mut report)?;
    // The files alone have all that it takes, whatever is wrong with the other
    // index.
    let start = Start::look(&target, project).ok().flatten();
    match start.filter(|start| start.copy(&target, project).unwrap_or(false)) {
        Some(Start { snapshot, .. }) => {
            let db = codemap_db::open(&target.config.database)?;
            // Nobody misses it if the computer stops now.
            db.execute_batch("PRAGMA synchronous = OFF")?;
            let plan = Plan::of_commit(snapshot, target.moved.to_vec());
            write_changes(db, target.config, plan, &mut session)?;
        }
        None => {
            remove_index(&target.config.database)?;
            write_new_of_commit(target, &mut session)?;
        }
    }
    Ok(())
}

/// How the index of the project differs from the commit.
struct Start {
    snapshot: Snapshot,
    /// When the project was listed. Each run has another time.
    run: Option<String>,
}

impl Start {
    fn look(target: &CommitToIndex, project: &Config) -> rusqlite::Result<Option<Self>> {
        let CommitToIndex { config, commit, .. } = *target;
        if !project.database.exists() {
            return Ok(None);
        }
        let db = open_read_only(&project.database)?;
        db.execute_batch("BEGIN")?;
        if why_unusable(&db, config)?.is_some() {
            return Ok(None);
        }
        let listed_at = now();
        let files = find_files_of_commit(config);
        let changes = find_in_folder(&db, config, files.paths)?;
        if is_new_index_faster(&db, changes.paths())? {
            return Ok(None);
        }
        let (inputs, fingerprint) = fingerprint::read(config, &files.known_to_git, None, "");
        let snapshot = Snapshot {
            listed_at,
            commit: commit.to_owned(),
            inputs,
            fingerprint,
            stored: None,
            is_moved: true,
            changes,
        };
        Ok(Some(Self { snapshot, run: meta(&db, "files_listed_at")? }))
    }

    /// Whether the copy is what somebody looked at.
    fn copy(&self, target: &CommitToIndex, project: &Config) -> Result<bool, Problem> {
        copy(&project.database, &target.config.database)?;
        let db = codemap_db::open(&target.config.database)?;
        db.execute_batch("DELETE FROM file_churn; DELETE FROM meta WHERE key LIKE 'churn_%';")?;
        Ok(meta(&db, "files_listed_at")? == self.run)
    }
}
