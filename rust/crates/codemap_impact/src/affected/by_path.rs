//! Files that code loads by their path, without an import: a worker, a child
//! process, a page that is read, a mock beside the file. The index has the paths
//! as the code has them.

use codemap_modules::paths::{folder_of, join, name_of};
use codemap_modules::{Modules, modules_in, package_name};
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::setups::package_around;
use super::{GoneImporters, conditions};
use crate::sql::rows;

const LOADS: &str = "
    SELECT file_path, kind, target FROM file_loads
    WHERE kind IN ('path', 'program-path', 'word') ORDER BY file_path, id";
/// `patch("app.tasks.send")` in Python.
pub(super) const PATCHED: &str =
    "SELECT file_path, target FROM file_loads WHERE kind = 'module' ORDER BY 1, 2";
const MOCKS: &str = "__mocks__/";

/// By each file, those that load it. It need not be one of the index.
pub(super) fn find_loads(
    db: &Connection,
    modules: &Modules,
    all: &[String],
) -> rusqlite::Result<GoneImporters> {
    let known = KnownFiles::new(all);
    let mut loads = conditions::find(db, all, &known)?;
    add_runtimes(all, &mut loads);
    let patched: Vec<(String, String)> =
        rows(db, PATCHED, [], |row| Ok((row.get(0)?, row.get(1)?)))?;
    if !patched.is_empty() {
        let python = PythonFiles::new(all);
        for (file, name) in patched {
            if let Some(path) = python.file_with(modules, &file, &name) {
                loads.entry(path.to_owned()).or_default().insert(file);
            }
        }
    }
    let paths: Vec<(String, String, String)> =
        rows(db, LOADS, [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    let mut last: Option<(String, &str)> = None;
    for (file, kind, target) in &paths {
        let folder = folder_of(file);
        if kind == "path" {
            let path = join(folder, target);
            loads.entry(known.spelled(&path).unwrap_or(path)).or_default().insert(file.clone());
            continue;
        }
        // Most words are no path.
        if kind == "word" && !known.names.contains(name_of(target)) {
            continue;
        }
        // One file has many of them.
        if last.as_ref().is_none_or(|(of, _)| of != file) {
            last = Some((file.clone(), package_around(file, all)));
        }
        let package = last.as_ref().map_or("", |(_, package)| package);
        // Where the program runs, nobody knows.
        let paths = [folder, package, ""].map(|folder| join(folder, target));
        if kind == "word" {
            for path in paths.into_iter().filter(|path| known.has(path) && path != file) {
                loads.entry(path).or_default().insert(file.clone());
            }
        } else {
            let there = paths.iter().find_map(|path| known.spelled(path));
            let [first, ..] = paths;
            loads.entry(there.unwrap_or(first)).or_default().insert(file.clone());
        }
    }
    Ok(loads)
}

/// The modules of the project, from the index. The disk would tell the same, but
/// slowly.
struct PythonFiles<'a> {
    /// `app/tasks` leads to `app/tasks.py` or `app/tasks/__init__.py`.
    paths: FxHashMap<&'a str, &'a str>,
    /// The last parts of all of them.
    names: FxHashSet<&'a str>,
}

impl<'a> PythonFiles<'a> {
    fn new(all: &'a [String]) -> Self {
        let modules = all.iter().filter_map(|path| {
            let module = path.strip_suffix(".py")?;
            Some((module.strip_suffix("/__init__").unwrap_or(module), &**path))
        });
        let paths: FxHashMap<_, _> = modules.collect();
        Self { names: paths.keys().map(|module| name_of(module)).collect(), paths }
    }

    /// The one that a file means with `app.tasks.send`.
    fn file_with(&self, modules: &Modules, file: &str, name: &str) -> Option<&'a str> {
        let mut starts = None;
        modules_in(name).find_map(|module| {
            let module = module.replace('.', "/");
            if !self.names.contains(name_of(&module)) {
                return None;
            }
            self.paths.get(&*module).copied().or_else(|| {
                let starts = starts.get_or_insert_with(|| modules.module_starts(file));
                starts.iter().find_map(|start| self.paths.get(&*join(start, &module)).copied())
            })
        })
    }
}

/// Whatever is compiled with JSX imports it, although no code says so.
fn add_runtimes(paths: &[String], loads: &mut GoneImporters) {
    let is_runtime = |path: &&String| {
        ["jsx-runtime", "jsx-dev-runtime"].contains(&name_of(without_ending(path)))
    };
    let has_jsx = |path: &&String| [".tsx", ".jsx"].iter().any(|ending| path.ends_with(ending));
    for runtime in paths.iter().filter(is_runtime) {
        loads.entry(runtime.clone()).or_default().extend(paths.iter().filter(has_jsx).cloned());
    }
}

const ENDINGS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "mjs", "cjs", "jsx"];

/// The files of the project, by what code can call them.
pub(crate) struct KnownFiles<'a> {
    paths: FxHashSet<&'a str>,
    /// Those of code, without the ending.
    stems: FxHashSet<&'a str>,
    /// The names of all of them, without the folder.
    names: FxHashSet<&'a str>,
}

impl<'a> KnownFiles<'a> {
    pub(crate) fn new(paths: &'a [String]) -> Self {
        let paths: FxHashSet<&str> = paths.iter().map(String::as_str).collect();
        let stem = |path: &&'a str| Some(without_ending(path)).filter(|stem| stem != path);
        Self {
            stems: paths.iter().filter_map(stem).collect(),
            names: paths.iter().map(|path| name_of(path)).collect(),
            paths,
        }
    }

    fn has(&self, path: &str) -> bool {
        self.paths.contains(path)
    }

    /// The file that `path` means. Code can name what a build makes of it, or
    /// leave out the ending.
    pub(crate) fn spelled(&self, path: &str) -> Option<String> {
        if self.paths.contains(path) {
            return Some(path.to_owned());
        }
        let stems = [without_ending(path).to_owned(), format!("{path}/index")];
        let mut paths = stems
            .iter()
            .filter(|stem| self.stems.contains(&***stem))
            .flat_map(|stem| ENDINGS.iter().map(move |ending| format!("{stem}.{ending}")));
        paths.find(|path| self.paths.contains(&**path))
    }
}

fn without_ending(path: &str) -> &str {
    path.rsplit_once('.')
        .filter(|(_, ending)| ENDINGS.contains(ending))
        .map_or(path, |(stem, _)| stem)
}

/// Who gets a mock in `__mocks__` in place of a file or a package. `reached` are
/// all files that the change concerns.
pub(super) fn find_mocked<'a>(
    db: &Connection,
    reached: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<GoneImporters> {
    let mut found = GoneImporters::new();
    let mocks: Vec<Mock> = reached.filter_map(Mock::of).collect();
    if mocks.is_empty() {
        return Ok(found);
    }
    let sql = "SELECT file_path, target FROM file_loads WHERE kind = 'mock' ORDER BY 1, 2";
    let texts: Vec<(String, String)> = rows(db, sql, [], |row| Ok((row.get(0)?, row.get(1)?)))?;
    for (file, text) in texts {
        for mock in mocks.iter().filter(|mock| mock.stands_for(folder_of(&file), &text)) {
            found.entry(mock.path.to_owned()).or_default().insert(file.clone());
        }
    }
    for mock in mocks {
        // Jest takes the one of a package without being asked.
        let importers: Vec<String> = rows(
            db,
            "SELECT DISTINCT file_path FROM package_imports WHERE package = ? ORDER BY 1",
            [package_name(mock.name)],
            |row| row.get(0),
        )?;
        if !importers.is_empty() {
            found.entry(mock.path.to_owned()).or_default().extend(importers);
        }
    }
    Ok(found)
}

struct Mock<'a> {
    path: &'a str,
    /// The folder with the file that it stands for.
    folder: &'a str,
    /// From there, or the name of a package.
    name: &'a str,
}

impl<'a> Mock<'a> {
    fn of(path: &'a str) -> Option<Self> {
        let at = path.rfind(MOCKS).filter(|&at| at == 0 || path[..at].ends_with('/'))?;
        let folder = path[..at].trim_end_matches('/');
        Some(Self { path, folder, name: without_ending(&path[at + MOCKS.len()..]) })
    }

    fn stands_for(&self, from: &str, named: &str) -> bool {
        let named = without_ending(named);
        if named.starts_with('.') {
            let target = join(if self.folder.is_empty() { "." } else { self.folder }, self.name);
            let named = join(from, named);
            return named == target || format!("{named}/index") == target;
        }
        // An alias such as `@/api` can lead anywhere.
        named == self.name || named.rsplit_once('/').is_some_and(|(_, last)| last == self.name)
    }
}
