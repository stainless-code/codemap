//! The index of a commit starts as a copy of the index of the project. Git
//! knows which files differ, so nobody has to read the others.

use std::path::Path;

use codemap_db::rusqlite::{self, Connection};
use codemap_modules::{ImportFolders, OtherCommit, ResolverInputs, is_lockfile};
use codemap_project::{Config, GitTree, git};
use rustc_hash::FxHashSet;

use crate::copy::copy;
use crate::inspect::{Snapshot, look_with_tree};
use crate::open::open;
use crate::run::Problem;

/// How often to look again, if another program writes to the index of the
/// project between the look and the copy.
const TRIES: usize = 3;

/// A copy of the index of the project, and what is known about the difference.
#[derive(Debug)]
pub struct Start {
    /// Nothing if nobody can tell, so that all files have to be compared.
    pub(crate) differing: Option<Differing>,
    /// What decided in the project where its imports lead.
    pub(crate) inputs: ResolverInputs,
    /// The index didn't follow an install yet.
    pub(crate) are_packages_installed: bool,
    pub(crate) import_folders: ImportFolders,
}

#[derive(Debug)]
pub(crate) struct Differing {
    /// Every file that the index knows and that is another one in the commit is
    /// in here. Others can be too. A file is the same if Git calls it so, also
    /// if the disk has it in another form, for example with other line ends.
    pub(crate) files: FxHashSet<String>,
    pub(crate) commit: OtherCommit,
}

impl Start {
    /// Copies the index to `to`. Nothing if it is no good start. What is written
    /// to it after the look would stay in the copy for good.
    pub fn copied(
        project: &Config,
        to: &Path,
        commit: &str,
        files: &FxHashSet<&str>,
    ) -> Result<Option<Self>, Problem> {
        if !project.database.exists() {
            return Ok(None);
        }
        for _ in 0..TRIES {
            let db = open(&project.database)?;
            let (Ok(snapshot), tree) = look_with_tree(&db, project)? else { return Ok(None) };
            let start = Self::new(&db, project, snapshot, tree.as_ref(), commit, files)?;
            if copy(&db, to, None)? {
                let copy = codemap_db::open(to)?;
                copy.execute_batch(
                    "DELETE FROM file_churn;
                     DELETE FROM meta WHERE key LIKE 'churn_%' OR key = 'import_folders';",
                )?;
                return Ok(Some(start));
            }
        }
        codemap_db::delete(to)?;
        Ok(None)
    }

    fn new(
        db: &Connection,
        project: &Config,
        snapshot: Snapshot,
        tree: Option<&GitTree>,
        commit: &str,
        files: &FxHashSet<&str>,
    ) -> rusqlite::Result<Self> {
        let Snapshot { stored, fingerprint, inputs, changes, .. } = snapshot;
        let differing = match tree {
            Some(tree) => Differing::find(db, project, tree, commit, files)?,
            None => None,
        };
        Ok(Self {
            differing: differing.map(|mut differing| {
                differing.files.extend(changes.paths().cloned());
                differing
            }),
            inputs,
            are_packages_installed: stored
                .is_none_or(|stored| stored.installed != fingerprint.installed),
            import_folders: changes.import_folders,
        })
    }
}

impl Differing {
    fn find(
        db: &Connection,
        project: &Config,
        tree: &GitTree,
        commit: &str,
        in_commit: &FxHashSet<&str>,
    ) -> rusqlite::Result<Option<Self>> {
        let Some(unwatched) = &tree.unwatched else { return Ok(None) };
        let Some(committed) = git::changed_between(&project.root, &tree.head, commit) else {
            return Ok(None);
        };
        let mut files: FxHashSet<String> = committed.into_iter().collect();
        files.extend(tree.dirty.iter().chain(unwatched).cloned());
        let has_come_or_gone =
            |path: &&String| tree.files.contains(*path) != in_commit.contains(path.as_str());
        let moved = files.iter().filter(has_come_or_gone).cloned().collect();
        let has_other_lockfile = files.iter().any(|path| is_lockfile(path));

        // Reading these took too long.
        let mut unread = db.prepare("SELECT path FROM files WHERE content_hash = ''")?;
        for path in unread.query_map([], |row| row.get(0))? {
            files.insert(path?);
        }
        Ok(Some(Self { files, commit: OtherCommit { moved, has_other_lockfile } }))
    }
}
