//! The index of a commit starts as a copy of the index of the project. Git
//! knows which files differ, so nobody has to read the others.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use codemap_db::rusqlite::{self, Connection};
use codemap_disk::Unwritten;
use codemap_modules::{OtherCommit, is_lockfile};
use codemap_project::{Config, GitTree, git, paths};
use codemap_text::hash;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::commit::Before;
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
    pub(crate) project: PathBuf,
    /// Nothing if nobody can tell, so that all files have to be compared.
    pub(crate) differing: Option<Differing>,
    pub(crate) before: Before,
}

#[derive(Debug)]
pub(crate) struct Differing {
    /// Every file that the index knows and that is another one in the commit is
    /// in here. Others can be too. A file is the same if Git calls it so, also
    /// if the disk has it in another form, for example with other line ends.
    files: FxHashSet<String>,
    /// All paths of the commit, and whether each is a plain file.
    in_commit: FxHashMap<String, bool>,
    /// The hashes of the files in the index.
    indexed: FxHashMap<String, String>,
    pub(crate) commit: OtherCommit,
}

impl Start {
    /// Copies the index to `to`. Nothing if it is no good start. What is written
    /// to it after the look would stay in the copy for good.
    pub fn copied(
        project: &Config,
        to: &Path,
        commit: &str,
        files: impl Iterator<Item = (String, bool)>,
    ) -> Result<Option<Self>, Problem> {
        if !project.database.exists() {
            return Ok(None);
        }
        let files: FxHashMap<String, bool> = files.collect();
        for _ in 0..TRIES {
            let db = open(&project.database)?;
            let (Ok(snapshot), tree) = look_with_tree(&db, project)? else { return Ok(None) };
            let start = Self::new(&db, project, snapshot, tree.as_ref(), commit, &files)?;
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
        files: &FxHashMap<String, bool>,
    ) -> rusqlite::Result<Self> {
        let Snapshot { stored, fingerprint, inputs, changes, .. } = snapshot;
        let differing = match tree {
            Some(tree) => Differing::find(db, project, tree, commit, files)?,
            None => None,
        };
        Ok(Self {
            project: project.root.clone(),
            differing: differing.map(|mut differing| {
                differing.files.extend(changes.paths().cloned());
                differing
            }),
            before: Before {
                inputs,
                are_packages_installed: stored
                    .is_none_or(|stored| stored.installed != fingerprint.installed),
                import_folders: changes.import_folders,
            },
        })
    }

    /// Whether the index of the commit has to read this file, if it reads files
    /// with such a name at all.
    pub fn reads(&self, path: &str) -> bool {
        self.differing.as_ref().is_none_or(|differing| !differing.has_same(path))
    }

    /// Whether files that nobody reads may be missing on the disk.
    pub const fn leaves_out_files(&self) -> bool {
        self.differing.is_some()
    }
}

impl Differing {
    fn find(
        db: &Connection,
        project: &Config,
        tree: &GitTree,
        commit: &str,
        in_commit: &FxHashMap<String, bool>,
    ) -> rusqlite::Result<Option<Self>> {
        let Some(unwatched) = &tree.unwatched else { return Ok(None) };
        let Some(committed) = git::changed_between(&project.root, &tree.head, commit) else {
            return Ok(None);
        };
        let mut files: FxHashSet<String> = committed.into_iter().collect();
        files.extend(tree.dirty.iter().chain(unwatched).cloned());
        let own_folder = paths::below(&project.root, &project.state_dir);
        let is_own =
            |path: &str| own_folder.as_ref().is_some_and(|folder| paths::is_below(folder, path));
        let has_come_or_gone = |path: &&String| {
            tree.files.contains(*path) != in_commit.contains_key(*path) && !is_own(path)
        };
        let moved = files.iter().filter(has_come_or_gone).cloned().collect();
        let has_other_lockfile = files.iter().any(|path| is_lockfile(path));

        let indexed: FxHashMap<String, String> = db
            .prepare("SELECT path, content_hash FROM files")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(Some(Self {
            files,
            in_commit: in_commit.clone(),
            indexed,
            commit: OtherCommit { moved, has_other_lockfile },
        }))
    }

    /// Whether the index has this file as it is in the commit. It has no hash of
    /// one that took too long to read.
    pub(crate) fn has_same(&self, path: &str) -> bool {
        self.in_commit.contains_key(path)
            && !self.files.contains(path)
            && self.indexed.get(path).is_some_and(|hash| !hash.is_empty())
    }

    /// All files of the commit, for a folder that has only some of them.
    pub(crate) fn unwritten(self: &Arc<Self>, root: &Path, from: Source) -> Option<Unwritten> {
        let differing = Arc::clone(self);
        let read = move |path: &str| {
            // Nobody may edit it between the look and now.
            let hash_then = differing.indexed.get(path).filter(|_| differing.has_same(path));
            if let Some(hash_then) = hash_then
                && let Ok(bytes) = codemap_disk::read(&from.project.join(path))
                && hash(&String::from_utf8_lossy(&bytes)) == *hash_then
            {
                return Ok(bytes);
            }
            git::read_at(&from.project, &from.commit, path)
        };
        let files = self.in_commit.iter().map(|(path, is_plain)| (path.as_str(), *is_plain));
        Unwritten::new(root, files, Box::new(read))
    }
}

/// Where the content of a file is that the folder of the commit doesn't have.
pub(crate) struct Source {
    pub(crate) project: PathBuf,
    pub(crate) commit: String,
}
