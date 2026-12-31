//! Which files differ from the index.

use codemap_db::meta;
use codemap_db::rusqlite::{self, Connection};
use codemap_modules::ImportFolders;
use codemap_project::{
    Config, DiskSpelling, GitTree, Included, IncludedInAnyCase, find_files, fold, git, paths,
};
use codemap_text::hash;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::now;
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
    /// So many of the files that somebody named have the content that the index
    /// knows.
    pub(crate) unchanged: usize,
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
    /// Only on a disk that ignores case.
    unchanged_folders: FxHashSet<String>,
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
        let times = codemap_disk::map(&indexed, |(path, _)| {
            if paths::is_excluded(path, &config.exclude_tracked_dir_names) {
                return None;
            }
            let found = codemap_disk::symlink_metadata(&config.root.join(path)).ok()?;
            found.is_file().then(|| modified(&found))
        });
        let unchanged_folders = if DiskSpelling::of(&config.root).is_some() {
            let listed_at = meta(db, "files_listed_at")?.and_then(|time| time.parse().ok());
            let files = indexed.iter().map(|(path, _)| path);
            find_unchanged_folders(config, listed_at.unwrap_or(0), files)
        } else {
            FxHashSet::default()
        };
        let files = indexed
            .into_iter()
            .zip(times)
            .map(|((path, modified), modified_now)| Seen { path, modified, modified_now })
            .collect();
        Ok(Self { files, import_folders, unchanged_folders })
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
    let listed = Listed::read(config, tree, &last_commit, &look, &indexed, &mut included);
    let Some(listed) = listed else {
        return Ok(None);
    };
    let Listed { files, mut candidates, unwatched } = listed;

    let former_scripts = former_scripts(db, config, &included)?;
    let mut deleted = Vec::new();
    let mut touched_at = FxHashMap::default();
    for Seen { path, modified, modified_now } in &look.files {
        let may_be_behind_link =
            unwatched.as_ref().is_none_or(|unwatched| unwatched.contains(path));
        let Some(modified_now) = modified_now
            .filter(|_| files.contains(path) && !former_scripts.contains(path))
            .filter(|_| !may_be_behind_link || included.is_there(path))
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
    let mut changes = Changes {
        changed: Vec::new(),
        deleted,
        unreadable: Vec::new(),
        unchanged: 0,
        touched: Vec::new(),
        import_folders: look.import_folders,
    };
    changes.compare(db, config, readable, |path| touched_at.get(path).copied())?;
    // It read them only to find out, and nobody wants to know how many.
    changes.unchanged = 0;
    changes.deleted.sort_unstable();
    if !is_moved {
        changes.compare_import_folders(config, &indexed);
    }
    Ok(Some(changes))
}

/// Scripts without an ending that lost the first line, which says that they are
/// Python.
fn former_scripts(
    db: &Connection,
    config: &Config,
    included: &Included,
) -> rusqlite::Result<FxHashSet<String>> {
    if !config.languages.python {
        return Ok(FxHashSet::default());
    }
    let mut scripts = db.prepare("SELECT path FROM files WHERE language = ?")?;
    let scripts = scripts.query_map([codemap_python::LANGUAGE], |row| row.get(0))?;
    scripts
        .filter(|path: &rusqlite::Result<String>| {
            path.as_ref().map_or(true, |path| included.is_former_script(path))
        })
        .collect()
}

/// Of the files that somebody named, those that differ.
pub(crate) fn find_among(
    db: &Connection,
    config: &Config,
    paths: &[String],
) -> rusqlite::Result<Changes> {
    let indexed = db
        .prepare("SELECT path FROM files")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<FxHashSet<String>>>()?;
    let indexed: FxHashSet<&str> = indexed.iter().map(String::as_str).collect();
    let mut included = Included::new(config);
    let former_scripts = former_scripts(db, config, &included)?;
    let (readable, gone): (Vec<String>, Vec<String>) = paths
        .iter()
        .cloned()
        .partition(|path| !former_scripts.contains(path) && included.is_readable(path));
    let mut deleted: Vec<String> =
        gone.into_iter().filter(|path| indexed.contains(path.as_str())).collect();
    if DiskSpelling::of(&config.root).is_some() {
        // The same files under a name that the disk no longer has.
        let named: FxHashSet<&str> = paths.iter().map(String::as_str).collect();
        let folded: FxHashSet<String> = paths.iter().map(|path| fold(path)).collect();
        let is_old = |path: &&&str| !named.contains(**path) && folded.contains(&fold(path));
        deleted.extend(indexed.iter().filter(is_old).map(|path| (*path).to_owned()));
    }
    let mut changes = Changes {
        changed: Vec::new(),
        deleted,
        unreadable: Vec::new(),
        unchanged: 0,
        touched: Vec::new(),
        import_folders: ImportFolders::look(db, &config.root, now())?,
    };
    let modified_at = |path: &str| {
        codemap_disk::symlink_metadata(&config.root.join(path)).ok().map(|found| modified(&found))
    };
    changes.compare(db, config, readable, modified_at)?;
    changes.deleted.sort_unstable();
    changes.compare_import_folders(config, &indexed);
    Ok(changes)
}

/// How the files of a commit differ. The index is the one of the project.
/// `paths` are those in `config.root`. Others can be missing there if the index
/// has the same.
pub(crate) fn find_in_folder(
    db: &Connection,
    config: &Config,
    mut paths: Vec<String>,
    has_same: impl Fn(&str) -> bool,
) -> rusqlite::Result<Changes> {
    let named: FxHashSet<&str> = paths.iter().map(String::as_str).collect();
    let indexed: Vec<String> = db
        .prepare("SELECT path FROM files ORDER BY path")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let (kept, deleted): (Vec<String>, Vec<String>) =
        indexed.into_iter().partition(|path| named.contains(path.as_str()) || has_same(path));
    let same: FxHashSet<String> = kept.into_iter().filter(|path| has_same(path)).collect();
    paths.retain(|path| !same.contains(path));
    let mut changes = Changes {
        changed: Vec::new(),
        deleted,
        unreadable: Vec::new(),
        unchanged: 0,
        touched: Vec::new(),
        import_folders: ImportFolders::default(),
    };
    changes.compare(db, config, paths, |_| None)?;
    changes.deleted.sort_unstable();
    Ok(changes)
}

impl Changes {
    /// Reads these files. `written_at` is the time of those that the index has
    /// with another one.
    fn compare(
        &mut self,
        db: &Connection,
        config: &Config,
        paths: Vec<String>,
        written_at: impl Fn(&str) -> Option<i64>,
    ) -> rusqlite::Result<()> {
        let hashes = codemap_disk::map(&paths, |path| {
            read_text(&config.root.join(path)).map(|(text, _)| hash(&text))
        });
        let known = known_hashes(db, &paths)?;
        for (path, hash) in paths.into_iter().zip(hashes) {
            match hash {
                Ok(hash) if known.get(&path) == Some(&hash) => {
                    self.unchanged += 1;
                    if let Some(at) = written_at(&path) {
                        self.touched.push((path, at));
                    }
                }
                Ok(_) => self.changed.push(path),
                Err(error) => {
                    let Unreadable { reason } = Unreadable::from(&error);
                    self.unreadable.extend(reason.map(|reason| (path.clone(), reason)));
                    if known.contains_key(&path) {
                        self.deleted.push(path);
                    }
                }
            }
        }
        Ok(())
    }

    fn compare_import_folders(&mut self, config: &Config, indexed: &FxHashSet<&str>) {
        let deleted: FxHashSet<&str> = self.deleted.iter().map(String::as_str).collect();
        let changed: FxHashSet<&str> = self.changed.iter().map(String::as_str).collect();
        self.import_folders.compare(&config.root, &|path| {
            changed.contains(path) || indexed.contains(path) && !deleted.contains(path)
        });
    }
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
    /// Nothing if Git can't tell what differs from `last_commit`.
    fn read(
        config: &Config,
        tree: Option<&GitTree>,
        last_commit: &str,
        look: &Look,
        indexed: &FxHashSet<&str>,
        included: &mut Included,
    ) -> Option<Self> {
        if last_commit.is_empty() {
            if !git::head(&config.root).is_empty() {
                return None;
            }
            let files: FxHashSet<String> = find_files(config).ok()?.paths.into_iter().collect();
            let unwatched = Some(FxHashSet::default());
            return Some(Self { candidates: files.clone(), files, unwatched });
        }
        let tree = tree?;
        let committed = if tree.head == last_commit {
            Vec::new()
        } else {
            git::changed_between(&config.root, last_commit, &tree.head)?
        };
        let mut differing: Vec<String> = committed.into_iter().chain(tree.dirty.clone()).collect();
        let mut files = tree.files.clone();
        let mut unwatched = tree.unwatched.clone();
        if let Some(spelling) = DiskSpelling::of(&config.root) {
            files = spell(config, files, &spelling, indexed, &look.unchanged_folders);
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
        Some(Self { files, candidates, unwatched })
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
    unchanged_folders: &FxHashSet<String>,
) -> FxHashSet<String> {
    let may_count = IncludedInAnyCase::new(config);
    files
        .into_iter()
        .map(|path| {
            let is_right = if indexed.contains(path.as_str()) {
                unchanged_folders.contains(folder_of(&path))
            } else {
                !may_count.takes(&path)
            };
            if is_right { path } else { spelling.spell(&path) }
        })
        .collect()
}

/// The folders of these files that look as they did when the index listed them, and
/// still have the same name.
///
/// A new name in a folder changes only that one, such as the `.codemap` in the project
/// itself. So its names are read, and the folders below can be unchanged.
fn find_unchanged_folders<'a>(
    config: &Config,
    listed_at: i64,
    files: impl Iterator<Item = &'a String>,
) -> FxHashSet<String> {
    let mut folders: FxHashSet<&str> = FxHashSet::default();
    for file in files {
        let mut folder = folder_of(file);
        while folders.insert(folder) {
            folder = folder_of(folder);
        }
    }
    // The ones above come first.
    let mut folders: Vec<&str> = folders.into_iter().collect();
    folders.sort_unstable();
    let are_unchanged = codemap_disk::map(&folders, |folder| {
        codemap_disk::symlink_metadata(&config.root.join(folder)).is_ok_and(|found| {
            found.is_dir() && paths::changed_at(&found).is_some_and(|at| at < listed_at - TIME_STEP)
        })
    });
    let mut unchanged = FxHashSet::default();
    // Of those that did change and still have their name.
    let mut names: FxHashMap<&str, FxHashSet<String>> = FxHashMap::default();
    for (folder, is_unchanged) in folders.into_iter().zip(are_unchanged) {
        let (above, name) = folder.rsplit_once('/').unwrap_or(("", folder));
        let has_its_name = folder.is_empty()
            || unchanged.contains(above)
            || names.get(above).is_some_and(|names| names.contains(name));
        if !has_its_name {
            continue;
        }
        if is_unchanged {
            unchanged.insert(folder.to_owned());
        } else {
            let found = codemap_disk::names(&config.root.join(folder));
            names.insert(folder, found.into_iter().collect());
        }
    }
    unchanged
}

/// `""` for the project itself.
fn folder_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

pub(crate) fn known_hashes(
    db: &Connection,
    paths: &[String],
) -> rusqlite::Result<FxHashMap<String, String>> {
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

#[cfg(test)]
mod tests {
    use std::time::Duration;
    use std::{fs, thread};

    use codemap_project::config::{Overrides, UserConfig};

    use super::*;

    #[test]
    fn a_new_name_changes_only_its_own_folder() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        for folder in ["src/deep/er", "other"] {
            fs::create_dir_all(root.join(folder)).unwrap();
        }
        let user = UserConfig::default();
        let config =
            Config::resolve(root, &root.join(".codemap"), user, &Overrides::default(), &mut |_| {})
                .unwrap();
        let files = ["a.ts", "src/deep/er/b.ts", "other/c.ts"].map(str::to_owned);
        thread::sleep(Duration::from_millis(TIME_STEP.unsigned_abs() + 100));
        let listed_at = now();
        let unchanged = || {
            let mut found: Vec<String> =
                find_unchanged_folders(&config, listed_at, files.iter()).into_iter().collect();
            found.sort_unstable();
            found
        };
        assert_eq!(unchanged(), ["", "other", "src", "src/deep", "src/deep/er"]);
        fs::create_dir(root.join(".codemap")).unwrap();
        assert_eq!(unchanged(), ["other", "src", "src/deep", "src/deep/er"]);
        fs::write(root.join("src/deep/new"), "").unwrap();
        assert_eq!(unchanged(), ["other", "src", "src/deep/er"]);
        // Its own time stays, and those below, too.
        fs::rename(root.join("src"), root.join("SRC")).unwrap();
        assert_eq!(unchanged(), ["other"]);
    }

    #[test]
    fn a_large_project_is_made_again_after_a_smaller_part() {
        for (count, limit) in [(1000, 400), (10_000, 2000), (40_000, 4000)] {
            let paths: Vec<String> = (0..count).map(|index| format!("{index}.ts")).collect();
            let db = Connection::open_in_memory().unwrap();
            codemap_db::create_tables(&db).unwrap();
            db.execute(
                "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
                 SELECT value, '', 100, 1, 'ts', 0, 0 FROM json_each(?)",
                [serde_json::Value::from(paths.clone()).to_string()],
            )
            .unwrap();
            assert!(!is_new_index_faster(&db, paths[1..limit].iter()).unwrap(), "{count}");
            assert!(is_new_index_faster(&db, paths[..limit].iter()).unwrap(), "{count}");
        }
    }
}
