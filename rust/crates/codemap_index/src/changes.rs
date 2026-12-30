//! Which files differ from the index.

use std::fs;

use codemap_db::meta;
use codemap_db::rusqlite::{self, Connection};
use codemap_modules::ImportFolders;
use codemap_project::{
    Config, DiskSpelling, GitTree, Included, IncludedInAnyCase, find_files, git, paths,
};
use codemap_text::hash;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::now;
use crate::parallel;
use crate::read::{Unreadable, modified, read_text};

/// Some file systems store times in steps of two seconds.
const TIME_STEP: i64 = 2000;

#[derive(Debug)]
pub(crate) struct Changes {
    /// New files, and those with another content.
    pub(crate) changed: Vec<String>,
    /// Files of the index that are gone, or that no longer count.
    pub(crate) deleted: Vec<String>,
    /// Each with the reason.
    pub(crate) unreadable: Vec<(String, String)>,
    /// They were written again with the same content, at this time.
    pub(crate) touched: Vec<(String, i64)>,
    pub(crate) import_folders: ImportFolders,
}

impl Changes {
    pub(crate) fn count(&self) -> usize {
        self.changed.len() + self.deleted.len()
    }

    /// All paths that differ.
    pub(crate) fn paths(&self) -> impl Iterator<Item = &String> {
        self.changed.iter().chain(&self.deleted)
    }
}

/// The files of the index as they are on the disk now. It takes no answer from
/// Git, so both can work at the same time.
pub(crate) struct Look {
    files: Vec<Seen>,
    import_folders: ImportFolders,
}

struct Seen {
    path: String,
    /// What the index says, in milliseconds since 1970.
    modified: i64,
    /// Nothing if it is no longer a file, or no longer counts.
    modified_now: Option<i64>,
}

impl Look {
    pub(crate) fn at(db: &Connection, config: &Config) -> rusqlite::Result<Self> {
        let import_folders = ImportFolders::look(db, &config.root, now())?;
        let indexed = db
            .prepare("SELECT path, last_modified FROM files ORDER BY path")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(String, i64)>>>()?;
        let times = parallel::map(&indexed, |(path, _)| {
            if paths::is_excluded(path, &config.exclude_tracked_dir_names) {
                return None;
            }
            let found = fs::symlink_metadata(config.root.join(path)).ok()?;
            found.is_file().then(|| modified(&found))
        });
        let files = indexed
            .into_iter()
            .zip(times)
            .map(|((path, modified), modified_now)| Seen { path, modified, modified_now })
            .collect();
        Ok(Self { files, import_folders })
    }
}

/// Nothing if only a new index can tell, for example because Git no longer
/// knows the commit of this one.
pub(crate) fn find(
    db: &Connection,
    config: &Config,
    tree: Option<&GitTree>,
    look: Look,
    is_moved: bool,
) -> rusqlite::Result<Option<Changes>> {
    let Some(last_commit) = meta(db, "last_indexed_commit")? else { return Ok(None) };
    let indexed: FxHashSet<&str> = look.files.iter().map(|file| file.path.as_str()).collect();
    let mut included = Included::new(config);
    let Some(listed) = Listed::read(db, config, tree, &last_commit, &indexed, &mut included)?
    else {
        return Ok(None);
    };
    let Listed { files, mut candidates, unwatched } = listed;

    let mut deleted = Vec::new();
    let mut touched_at = FxHashMap::default();
    for Seen { path, modified, modified_now } in &look.files {
        let may_be_behind_link =
            unwatched.as_ref().is_none_or(|unwatched| unwatched.contains(path));
        let Some(modified_now) = modified_now
            .filter(|_| files.contains(path) && (!may_be_behind_link || included.is_there(path)))
        else {
            deleted.push(path.clone());
            candidates.remove(path);
            continue;
        };
        if modified_now != *modified {
            touched_at.insert(path.as_str(), modified_now);
        }
        if is_moved || modified_now != *modified {
            candidates.insert(path.clone());
        }
    }

    let mut candidates: Vec<String> =
        candidates.into_iter().filter(|path| files.contains(path)).collect();
    candidates.sort_unstable();
    let (readable, left_out): (Vec<_>, Vec<_>) =
        candidates.into_iter().partition(|path| included.is_readable(path));
    deleted.extend(left_out.into_iter().filter(|path| indexed.contains(path.as_str())));
    let hashes = parallel::map(&readable, |path| {
        read_text(&config.root.join(path)).map(|(text, _)| hash(&text))
    });

    let known = known_hashes(db, &readable)?;
    let mut changes = Changes {
        changed: Vec::new(),
        deleted,
        unreadable: Vec::new(),
        touched: Vec::new(),
        import_folders: look.import_folders,
    };
    for (path, hash) in readable.into_iter().zip(hashes) {
        match hash {
            Ok(hash) if known.get(&path) == Some(&hash) => {
                if let Some(&at) = touched_at.get(path.as_str()) {
                    changes.touched.push((path, at));
                }
            }
            Ok(_) => changes.changed.push(path),
            Err(error) => {
                let Unreadable { reason } = Unreadable::from(&error);
                changes.unreadable.extend(reason.map(|reason| (path.clone(), reason)));
                if indexed.contains(path.as_str()) {
                    changes.deleted.push(path);
                }
            }
        }
    }
    changes.deleted.sort_unstable();
    if !is_moved {
        let deleted: FxHashSet<&str> = changes.deleted.iter().map(String::as_str).collect();
        let changed: FxHashSet<&str> = changes.changed.iter().map(String::as_str).collect();
        changes.import_folders.compare(&config.root, &|path| {
            changed.contains(path) || indexed.contains(path) && !deleted.contains(path)
        });
    }
    Ok(Some(changes))
}

/// What Git says, or without it a walk through the project.
struct Listed {
    /// Of the files of the index only those in here still count.
    files: FxHashSet<String>,
    /// They may differ from the index.
    candidates: FxHashSet<String>,
    /// Files that Git doesn't look at. Nothing if any could be one.
    unwatched: Option<FxHashSet<String>>,
}

impl Listed {
    fn read(
        db: &Connection,
        config: &Config,
        tree: Option<&GitTree>,
        last_commit: &str,
        indexed: &FxHashSet<&str>,
        included: &mut Included,
    ) -> rusqlite::Result<Option<Self>> {
        if last_commit.is_empty() {
            if !git::head(&config.root).is_empty() {
                return Ok(None);
            }
            let Ok(found) = find_files(config) else { return Ok(None) };
            let files: FxHashSet<String> = found.paths.into_iter().collect();
            let unwatched = Some(FxHashSet::default());
            return Ok(Some(Self { candidates: files.clone(), files, unwatched }));
        }
        let Some(tree) = tree else { return Ok(None) };
        let committed = if tree.head == last_commit {
            Vec::new()
        } else {
            match git::changed_between(&config.root, last_commit, &tree.head) {
                Some(paths) => paths,
                None => return Ok(None),
            }
        };
        let mut differing: Vec<String> = committed.into_iter().chain(tree.dirty.clone()).collect();
        let mut files = tree.files.clone();
        let mut unwatched = tree.unwatched.clone();
        if let Some(spelling) = DiskSpelling::of(&config.root) {
            let listed_at = meta(db, "files_listed_at")?.and_then(|time| time.parse().ok());
            let folders = Folders::new(config, listed_at.unwrap_or(0));
            files = spell(config, files, &spelling, indexed, folders);
            for path in &mut differing {
                *path = spelling.spell(path);
            }
            unwatched =
                unwatched.map(|paths| paths.iter().map(|path| spelling.spell(path)).collect());
        }
        let counts = |path: &String| !paths::is_excluded(path, &config.exclude_tracked_dir_names);
        let mut candidates: FxHashSet<String> = differing
            .into_iter()
            .filter(|path| {
                counts(path) && (indexed.contains(path.as_str()) || included.takes(path))
            })
            .collect();
        let mut is_new = |path: &&String| {
            !indexed.contains(path.as_str())
                && counts(path)
                && included.takes(path)
                && included.is_readable(path)
        };
        candidates.extend(files.iter().filter(&mut is_new).cloned());
        Ok(Some(Self { files, candidates, unwatched }))
    }
}

/// On a disk that ignores case, Git keeps a spelling that the disk no longer
/// has. Reading all folders would take long, so only those are read where
/// something may have changed.
fn spell(
    config: &Config,
    files: FxHashSet<String>,
    spelling: &DiskSpelling,
    indexed: &FxHashSet<&str>,
    mut folders: Folders,
) -> FxHashSet<String> {
    let may_count = IncludedInAnyCase::new(config);
    files
        .into_iter()
        .map(|path| {
            let is_right = if indexed.contains(path.as_str()) {
                folders.are_unchanged(path.rsplit_once('/').map_or("", |(folder, _)| folder))
            } else {
                !may_count.takes(&path)
            };
            if is_right { path } else { spelling.spell(&path) }
        })
        .collect()
}

/// Whether folders look as they did when the index listed them.
struct Folders<'a> {
    config: &'a Config,
    listed_at: i64,
    known: FxHashMap<String, bool>,
}

impl<'a> Folders<'a> {
    fn new(config: &'a Config, listed_at: i64) -> Self {
        Self { config, listed_at, known: FxHashMap::default() }
    }

    /// With all folders above.
    fn are_unchanged(&mut self, folder: &str) -> bool {
        if let Some(&known) = self.known.get(folder) {
            return known;
        }
        let found = fs::symlink_metadata(self.config.root.join(folder));
        let is_unchanged = found.is_ok_and(|found| {
            found.is_dir()
                && paths::changed_at(&found).is_some_and(|at| at < self.listed_at - TIME_STEP)
        }) && (folder.is_empty()
            || self.are_unchanged(folder.rsplit_once('/').map_or("", |(above, _)| above)));
        self.known.insert(folder.to_owned(), is_unchanged);
        is_unchanged
    }
}

fn known_hashes(db: &Connection, paths: &[String]) -> rusqlite::Result<FxHashMap<String, String>> {
    let paths = serde_json::Value::from(paths).to_string();
    db.prepare(
        "SELECT f.path, f.content_hash FROM json_each(?) p CROSS JOIN files f ON f.path = p.value",
    )?
    .query_map([paths], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// Whether reading everything again takes less time than an update.
#[expect(clippy::cast_precision_loss, reason = "a rough estimate")]
pub(crate) fn is_new_index_faster<'a>(
    db: &Connection,
    paths: impl Iterator<Item = &'a String>,
) -> rusqlite::Result<bool> {
    const ALWAYS_UPDATE_BELOW: usize = 50;
    const MAX_SHARE: f64 = 0.4;
    let paths: Vec<&str> = paths.map(String::as_str).collect();
    if paths.len() < ALWAYS_UPDATE_BELOW {
        return Ok(false);
    }
    let read = |row: &rusqlite::Row| Ok((row.get::<_, i64>(0)? as f64, row.get::<_, f64>(1)?));
    let (files, bytes) = db.query_row("SELECT count(*), total(size) FROM files", [], read)?;
    let count = paths.len() as f64;
    let paths = serde_json::Value::from(paths).to_string();
    let (known, known_bytes) = db.query_row(
        "SELECT count(*), total(size) FROM files WHERE path IN (SELECT value FROM json_each(?))",
        [paths],
        read,
    )?;
    let new_bytes = (count - known) * (bytes / files.max(1.0));
    let share = (20.0 / files.sqrt()).min(MAX_SHARE);
    Ok(known_bytes + new_bytes >= bytes * share)
}
