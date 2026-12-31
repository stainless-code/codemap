//! What one file in Go has to know about the others: which of them declare a name that
//! it uses, in its own package or in one that it imports.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use codemap_db::rusqlite::{self, Connection};
use codemap_go::{Declares, declares};
use codemap_modules::GoModules;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::changes::Changes;

/// For one run, because it remembers what it read. Several threads can ask it.
pub(crate) struct GoProject {
    root: PathBuf,
    pub(crate) modules: Arc<GoModules>,
    folders: Mutex<FxHashMap<String, Arc<Folder>>>,
}

/// Most often one package, and the one of its tests, `store_test`.
#[derive(Default)]
struct Folder {
    packages: Vec<Package>,
}

#[derive(Default)]
struct Package {
    name: String,
    files: Vec<File>,
    /// The numbers of the files that declare each.
    names: FxHashMap<String, Vec<usize>>,
}

struct File {
    path: String,
    is_test: bool,
    runs: bool,
}

impl Folder {
    fn of(files: impl Iterator<Item = (String, Declares)>) -> Self {
        let mut folder = Self::default();
        for (path, Declares { package, names, runs }) in files {
            let known = folder.packages.iter().position(|one| one.name == package);
            let at = known.unwrap_or_else(|| {
                folder.packages.push(Package { name: package, ..Package::default() });
                folder.packages.len() - 1
            });
            let package = &mut folder.packages[at];
            for name in names {
                package.names.entry(name).or_default().push(package.files.len());
            }
            let is_test = path.ends_with("_test.go");
            package.files.push(File { path, is_test, runs });
        }
        folder
    }

    /// The one that others import. A script beside it, `//go:build ignore`, is a `main` of
    /// its own.
    fn imported(&self) -> Option<&Package> {
        let is_code = |package: &&Package| package.files.iter().any(|file| !file.is_test);
        let code = self.packages.iter().filter(is_code);
        code.max_by_key(|package| (package.name != "main", package.files.len()))
    }
}

impl GoProject {
    pub(crate) fn new(root: PathBuf, modules: Arc<GoModules>) -> Self {
        Self { root, modules, folders: Mutex::default() }
    }

    pub(crate) fn seen_from<'a>(&'a self, path: &'a str) -> SeenFrom<'a> {
        SeenFrom { project: self, path }
    }

    fn folder(&self, folder: &str) -> Arc<Folder> {
        let known = || self.folders.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(found) = known().get(folder) {
            return Arc::clone(found);
        }
        let files = self.modules.files_in(folder);
        let read = files.iter().map(|path| (path.clone(), self.declares(path)));
        let found = Arc::new(Folder::of(read));
        known().insert(folder.to_owned(), Arc::clone(&found));
        found
    }

    fn declares(&self, path: &str) -> Declares {
        let source = codemap_disk::read(&self.root.join(path)).unwrap_or_default();
        declares(&codemap_text::text_of(source))
    }

    /// Files with the same text as before whose rows are other ones now, because a name
    /// that they use stands in another file, or no longer in one.
    pub(crate) fn files_to_read_again(
        &self,
        db: &Connection,
        changes: &Changes,
    ) -> rusqlite::Result<Vec<String>> {
        let mut moved: FxHashMap<&str, Moved> = FxHashMap::default();
        for path in changes.paths().filter(|path| codemap_text::has_go_ending(path)) {
            let before = declared_before(db, path)?;
            let is_there = !changes.deleted.contains(path);
            let now = if is_there { self.declares(path) } else { Declares::default() };
            if before.as_ref() == Some(&now) || before.is_none() && !is_there {
                continue;
            }
            let before = before.unwrap_or_default();
            let moved = moved.entry(around(path)).or_default();
            let is_other_package = before.package != now.package;
            moved.has_other_name |= is_other_package;
            moved.runs_other_files |= is_other_package || before.runs != now.runs;
            let (old, new): (FxHashSet<_>, FxHashSet<_>) =
                (before.names.into_iter().collect(), now.names.into_iter().collect());
            if is_other_package {
                moved.names.extend(old.union(&new).cloned());
            } else {
                moved.names.extend(old.symmetric_difference(&new).cloned());
            }
        }
        if moved.is_empty() {
            return Ok(Vec::new());
        }
        let read_already: FxHashSet<&String> = changes.paths().collect();
        let mut again: Vec<String> = Vec::new();
        for path in users_in_folder(db, &moved)?.into_iter().chain(self.importers(db, &moved)?) {
            if !read_already.contains(&path) {
                again.push(path);
            }
        }
        again.sort_unstable();
        again.dedup();
        Ok(again)
    }

    fn importers(
        &self,
        db: &Connection,
        moved: &FxHashMap<&str, Moved>,
    ) -> rusqlite::Result<Vec<String>> {
        let mut found: Vec<String> = Vec::new();
        let mut imports = db.prepare(
            "SELECT s.file_path, s.source, s.imported_name, s.kind
             FROM files f CROSS JOIN import_specifiers s ON s.file_path = f.path
             WHERE f.language = 'go' ORDER BY s.file_path",
        )?;
        let mut rows = imports.query([])?;
        while let Some(row) = rows.next()? {
            let (path, source) = (row.get_ref(0)?.as_str()?, row.get_ref(1)?.as_str()?);
            if found.last().is_some_and(|last| last == path) {
                continue;
            }
            // Also one that is empty now, or that nobody had before.
            let Some(folder) = self.modules.place_of(path, source) else { continue };
            let Some(moved) = moved.get(&*folder) else { continue };
            let name = row.get_ref(2)?.as_str()?;
            let is_named = row.get_ref(3)?.as_str()? == "named";
            if moved.has_other_name
                || if is_named { moved.names.contains(name) } else { moved.runs_other_files }
            {
                found.push(path.to_owned());
            }
        }
        Ok(found)
    }
}

/// What has come or gone in the files of a folder.
#[derive(Default)]
struct Moved {
    names: FxHashSet<String>,
    has_other_name: bool,
    runs_other_files: bool,
}

/// What the index knows of a file. Nothing for a new one.
fn declared_before(db: &Connection, path: &str) -> rusqlite::Result<Option<Declares>> {
    let mut known = db.prepare_cached(
        "SELECT coalesce(s.owner_symbol_name, ''), f.has_side_effects
         FROM files f LEFT JOIN scopes s ON s.file_path = f.path AND s.local_id = 0
         WHERE f.path = ?",
    )?;
    let mut rows = known.query([path])?;
    let Some(row) = rows.next()? else { return Ok(None) };
    let (package, runs) = (row.get(0)?, row.get(1)?);
    let mut names = db.prepare_cached(
        "SELECT name FROM symbols
         WHERE file_path = ? AND scope_local_id = 0 AND parent_name IS NULL AND name <> 'init'
         ORDER BY id",
    )?;
    let mut seen = FxHashSet::default();
    let mut names: Vec<String> =
        names.query_map([path], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
    names.retain(|name| seen.insert(name.clone()));
    Ok(Some(Declares { package, names, runs }))
}

/// Files that use one of the names without an import.
fn users_in_folder(
    db: &Connection,
    moved: &FxHashMap<&str, Moved>,
) -> rusqlite::Result<Vec<String>> {
    let mut find = db.prepare(
        "SELECT f.path FROM files f
         WHERE f.language = 'go' AND f.path GLOB ?1 || '*.go' AND f.path NOT GLOB ?1 || '*/*'
           AND EXISTS (
             SELECT 1 FROM json_each(?2) moved
             CROSS JOIN \"references\" r ON r.name = moved.value AND r.file_path = f.path
           )",
    )?;
    let mut found = Vec::new();
    #[expect(clippy::iter_over_hash_type, reason = "the result is sorted")]
    for (folder, moved) in moved {
        let start = if folder.is_empty() { String::new() } else { format!("{folder}/") };
        let start = codemap_text::escaped_glob(&start);
        let names = moved.names.iter().map(String::as_str).collect::<serde_json::Value>();
        let mut rows = find.query([&*start, &names.to_string()])?;
        while let Some(row) = rows.next()? {
            found.push(row.get(0)?);
        }
    }
    Ok(found)
}

/// The folder around a file, `""` for the root.
fn around(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

pub(crate) struct SeenFrom<'a> {
    project: &'a GoProject,
    path: &'a str,
}

impl SeenFrom<'_> {
    fn imported<T>(&self, path: &str, read: impl FnOnce(&Package) -> T) -> Option<T> {
        let folder = self.project.modules.folder_of(self.path, path)?;
        self.project.folder(&folder).imported().map(read)
    }
}

impl codemap_go::Packages for SeenFrom<'_> {
    fn name_of(&self, path: &str) -> Option<String> {
        self.imported(path, |package| package.name.clone())
    }

    fn files_with(&self, path: &str, name: &str) -> Vec<String> {
        let files = self.imported(path, |package| {
            let files = package.names.get(name).into_iter().flatten();
            let files = files.map(|&at| &package.files[at]);
            // A `store_test` in the same folder also has what the tests of `store` declare.
            let is_beside = |file: &File| {
                self.path.ends_with("_test.go") && around(&file.path) == around(self.path)
            };
            let files = files.filter(|file| !file.is_test || is_beside(file));
            files.map(|file| file.path.clone()).collect()
        });
        files.unwrap_or_default()
    }

    fn files_that_run(&self, path: &str) -> Vec<String> {
        let files = self.imported(path, |package| {
            let mut code = package.files.iter().filter(|file| !file.is_test).peekable();
            let first = code.peek().map(|file| file.path.clone());
            let running: Vec<String> =
                code.filter(|file| file.runs).map(|file| file.path.clone()).collect();
            // Somebody imports the package, also if nothing of it runs.
            if running.is_empty() { first.into_iter().collect() } else { running }
        });
        files.unwrap_or_default()
    }

    fn siblings_with(&self, package: &str, name: &str) -> Vec<String> {
        let folder = self.project.folder(around(self.path));
        let Some(package) = folder.packages.iter().find(|one| one.name == package) else {
            return Vec::new();
        };
        let sees_tests = self.path.ends_with("_test.go");
        let files = package.names.get(name).into_iter().flatten().map(|&at| &package.files[at]);
        let files = files.filter(|file| (sees_tests || !file.is_test) && file.path != self.path);
        files.map(|file| file.path.clone()).collect()
    }
}
