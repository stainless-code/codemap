//! Files that code loads by their path, without an import: a worker, a child
//! process, a page that is read, a mock beside the file.

use std::path::Path;
use std::sync::LazyLock;

use codemap_modules::package_name;
use codemap_modules::paths::{folder_of, join, name_of};
use indexmap::IndexSet;
use regex::Regex;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::setups::package_around;
use super::{GoneImporters, conditions};
use crate::sql::{has_rows, json, rows};
use crate::strings::{Quoted, strings_in};

/// Code with one of these names may hand a path to something that loads it.
const LOADERS: [&str; 7] =
    ["Worker", "SharedWorker", "fork", "URL", "serviceWorker", "createRequire", "__dirname"];
/// Files that can start another program, or import something computed. A path in
/// any of their texts can be the one.
const STARTING: &str = "
    SELECT file_path FROM imports WHERE source IN
      ('child_process', 'node:child_process', 'execa', 'cross-spawn', 'tinyexec', 'zx')
    UNION SELECT file_path FROM dynamic_imports WHERE source_kind = 'expression'
    ORDER BY 1";
const TEST_TOOLS: [&str; 3] = ["jest", "vi", "vitest"];
pub(super) const CODE: &str = "
    language IN
      ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro')";
/// So far a call and its brackets can begin before a text.
const BEFORE: usize = 200;
const MOCKS: &str = "__mocks__/";

static LOADS: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"(?:\bnew\s+(?:Shared)?Worker|\bfork|\bserviceWorker\s*\.\s*register|\brequire\s*\.\s*resolve|\bmeta\s*\.\s*resolve|\bcreateRequire\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))\s*\(\s*$",
    )
});
static URL: LazyLock<Regex> = LazyLock::new(|| regex(r"\bnew\s+URL\(\s*$"));
static OWN_URL: LazyLock<Regex> = LazyLock::new(|| regex(r"^\s*,\s*import\.meta\.url\b"));
static BELOW_FOLDER: LazyLock<Regex> =
    LazyLock::new(|| regex(r"(?:\b__dirname|\bimport\.meta\.dirname)\s*[,+]\s*$"));
static FOLDER_IN_TEXT: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^\$\{(?:__dirname|import\.meta\.dirname)\}/"));
static MOCKED: LazyLock<Regex> = LazyLock::new(|| {
    regex(
        r"\b(?:vi|vitest|jest)\s*\.\s*(?:mock|doMock|unstable_mockModule|createMockFromModule|genMockFromModule)\s*(?:<[^()]*>)?\(\s*(?:import\(\s*)?$",
    )
});

fn regex(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a valid pattern")
}

/// What stands before a text, as far as somebody has to look.
pub(super) fn before<'a>(source: &'a str, found: &Quoted) -> &'a str {
    let mut from = found.start.saturating_sub(BEFORE);
    while !source.is_char_boundary(from) {
        from += 1;
    }
    &source[from..found.start]
}

/// By each file, those that load it. It need not be one of the index.
pub(super) fn find_loads(
    db: &Connection,
    root: &Path,
    all: &[String],
) -> rusqlite::Result<GoneImporters> {
    let known = KnownFiles::new(all);
    let mut loads = conditions::find(db, root, all)?;
    add_runtimes(all, &mut loads);
    let starting: FxHashSet<String> =
        rows(db, STARTING, [], |row| row.get(0))?.into_iter().collect();
    let files: IndexSet<String> =
        files_with(db, &LOADERS)?.into_iter().chain(starting.iter().cloned()).collect();
    let files: Vec<String> = files.into_iter().collect();
    let loaded = codemap_disk::map(&files, |file| {
        loaded_by(
            file,
            &read(root, file),
            package_around(file, all),
            starting.contains(file),
            &known,
        )
    });
    for (file, paths) in files.iter().zip(loaded) {
        for path in paths {
            loads.entry(path).or_default().insert(file.clone());
        }
    }
    Ok(loads)
}

/// `is_starting` is for a file that can start any path in its texts.
fn loaded_by(
    file: &str,
    source: &str,
    package: &str,
    is_starting: bool,
    known: &KnownFiles,
) -> Vec<String> {
    let folder = folder_of(file);
    let mut loaded = Vec::new();
    for found in strings_in(source) {
        let Some((path, is_from_project)) = path_in(source, &found) else {
            if is_starting {
                let words = found.text.split_ascii_whitespace().filter(|word| word.contains('/'));
                let paths = words.flat_map(|word| [folder, package, ""].map(|at| join(at, word)));
                loaded.extend(paths.filter(|path| known.paths.contains(&**path) && *path != file));
            }
            continue;
        };
        let folders =
            [Some(folder), is_from_project.then_some(package), is_from_project.then_some("")];
        let paths = folders.into_iter().flatten().map(|folder| join(folder, path));
        let paths: Vec<String> = paths.collect();
        let there = paths.iter().find_map(|path| known.spelled(path));
        loaded.extend(there.or_else(|| paths.into_iter().next()));
    }
    loaded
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

/// The path that something loads, and whether it can also start at the folder in
/// which the program runs.
fn path_in<'a>(source: &str, found: &Quoted<'a>) -> Option<(&'a str, bool)> {
    let text = found.text;
    if let Some(folder) = FOLDER_IN_TEXT.find(text) {
        return Some((&text[folder.end()..], false));
    }
    if text.is_empty() || text.contains("${") {
        return None;
    }
    let before = before(source, found);
    // All of the patterns end with one of these.
    if !before.trim_ascii_end().ends_with(['(', ',', '+']) {
        return None;
    }
    if BELOW_FOLDER.is_match(before) {
        return Some((text.trim_start_matches('/'), false));
    }
    let after = &source[found.start + text.len() + 2..];
    if URL.is_match(before) && OWN_URL.is_match(after) {
        return Some((text, false));
    }
    (text.starts_with('.') && LOADS.is_match(before)).then_some((text, true))
}

const ENDINGS: [&str; 8] = ["ts", "tsx", "mts", "cts", "js", "mjs", "cjs", "jsx"];

/// The files of the project, by what code can call them.
pub(crate) struct KnownFiles<'a> {
    paths: FxHashSet<&'a str>,
    /// Those of code, without the ending.
    stems: FxHashSet<&'a str>,
}

impl<'a> KnownFiles<'a> {
    pub(crate) fn new(paths: &'a [String]) -> Self {
        let paths: FxHashSet<&str> = paths.iter().map(String::as_str).collect();
        let stem = |path: &&'a str| Some(without_ending(path)).filter(|stem| stem != path);
        Self { stems: paths.iter().filter_map(stem).collect(), paths }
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
    root: &Path,
    reached: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<GoneImporters> {
    let mut found = GoneImporters::new();
    let mocks: Vec<Mock> = reached.filter_map(Mock::of).collect();
    if mocks.is_empty() {
        return Ok(found);
    }
    let files = files_with(db, &TEST_TOOLS)?;
    let mocked: Vec<Vec<&str>> = codemap_disk::map(&files, |file| {
        let source = read(root, file);
        let is_mocked = |text: &Quoted| {
            let before = before(&source, text);
            before.trim_ascii_end().ends_with('(') && MOCKED.is_match(before)
        };
        let texts: Vec<Quoted> = strings_in(&source).filter(is_mocked).collect();
        let is_one =
            |mock: &&Mock| texts.iter().any(|text| mock.stands_for(folder_of(file), text.text));
        mocks.iter().filter(is_one).map(|mock| mock.path).collect()
    });
    for (file, paths) in files.iter().zip(mocked) {
        for path in paths {
            found.entry(path.to_owned()).or_default().insert(file.clone());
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

/// An index of the imports alone doesn't know the names in the code.
fn files_with(db: &Connection, names: &[&str]) -> rusqlite::Result<Vec<String>> {
    if has_rows(db, r#"SELECT 1 FROM "references" LIMIT 1"#, [])? {
        let sql = r#"SELECT file_path FROM "references"
                     WHERE name IN (SELECT value FROM json_each(?))
                     UNION SELECT file_path FROM calls
                     WHERE callee_name IN ('require.resolve', '*.resolve')
                     ORDER BY 1"#;
        rows(db, sql, [json(names)], |row| row.get(0))
    } else {
        rows(db, &format!("SELECT path FROM files WHERE {CODE} ORDER BY path"), [], |row| {
            row.get(0)
        })
    }
}

fn read(root: &Path, path: &str) -> String {
    let bytes = codemap_disk::read(&root.join(path)).unwrap_or_default();
    String::from_utf8_lossy(&bytes).into_owned()
}
