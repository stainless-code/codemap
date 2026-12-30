//! The index of a commit starts as a copy of the index of the project. Git
//! knows which files differ, so nobody has to read the others.

use std::path::Path;

use codemap_db::rusqlite::{self, Connection};
use codemap_modules::{ImportFolders, OtherCommit, ResolverInputs, is_lockfile};
use codemap_project::{Config, GitTree, git};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::copy::copy;
use crate::inspect::{Snapshot, look_with_tree};
use crate::open::open;
use crate::run::Problem;

/// How often to look again, if another program writes to the index of the
/// project between the look and the copy.
const TRIES: usize = 3;

/// The files of a commit by their paths from the project, with their sizes.
/// Nothing for a size that Git can't tell without a download.
pub type CommitFiles<'a> = FxHashMap<&'a str, Option<i64>>;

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
    /// in here. Others can be too.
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
        files: &CommitFiles,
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
        files: &CommitFiles,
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
        in_commit: &CommitFiles,
    ) -> rusqlite::Result<Option<Self>> {
        let Some(unwatched) = &tree.unwatched else { return Ok(None) };
        let Some(committed) = git::changed_between(&project.root, &tree.head, commit) else {
            return Ok(None);
        };
        let mut files: FxHashSet<String> = committed.into_iter().collect();
        files.extend(tree.dirty.iter().chain(unwatched).cloned());
        let has_come_or_gone =
            |path: &&String| tree.files.contains(*path) != in_commit.contains_key(path.as_str());
        let moved = files.iter().filter(has_come_or_gone).cloned().collect();
        let has_other_lockfile = files.iter().any(|path| is_lockfile(path));

        let mut indexed = db.prepare("SELECT path, size, line_count, content_hash FROM files")?;
        let mut indexed = indexed.query([])?;
        while let Some(row) = indexed.next()? {
            let path = row.get_ref(0)?.as_str()?;
            let Some(size) = in_commit.get(path) else { continue };
            let Some(size) = size else { return Ok(None) };
            let on_disk: i64 = row.get(1)?;
            let line_breaks = row.get::<_, i64>(2)? - 1;
            // Git writes some files in another form than it stores them, and the
            // disk can have either. `\r\n` alone makes no other rows.
            let is_as_stored = on_disk == *size || on_disk - line_breaks == *size;
            let was_read = !row.get_ref(3)?.as_str()?.is_empty();
            if !(is_as_stored && was_read) {
                files.insert(path.to_owned());
            }
        }
        Ok(Some(Self { files, commit: OtherCommit { moved, has_other_lockfile } }))
    }
}
