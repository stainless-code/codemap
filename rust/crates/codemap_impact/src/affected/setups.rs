//! What a test runner loads for every test: its config, and the files that the
//! config names. No test imports them, so a change in one, or in what it
//! imports, reaches the tests below the config.

use std::path::Path;

use codemap_loads::{Kind, MANIFEST, is_config, loads_of_config};
use codemap_modules::paths::{folder_of, join, name_of};
use codemap_project::paths::is_below;
use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::FxHashMap;

use super::AffectedTest;

#[derive(Default)]
pub(super) struct Setups {
    /// Those that `is_known` doesn't have.
    pub(super) tests: Vec<AffectedTest>,
    /// Why there may be more.
    pub(super) open_ends: Vec<String>,
}

/// `reached` are the files that the change concerns, each with its distance.
pub(super) fn find(
    db: &Connection,
    root: &Path,
    paths: &[String],
    reached: &IndexMap<String, u32>,
    max_depth: u32,
    is_known: &dyn Fn(&str) -> bool,
    is_test: &dyn Fn(&str) -> rusqlite::Result<bool>,
) -> rusqlite::Result<Setups> {
    let mut setups = Setups::default();
    let mut found: IndexMap<&str, (&str, u32)> = IndexMap::new();
    let reached = Reached::new(reached);
    let is_one = |path: &&String| name_of(path) == MANIFEST || is_config(path);
    let configs = paths.iter().filter(is_one).filter(|path| is_read(path, paths));
    let configs: Vec<&String> = configs.collect();
    let named = Named::read(db, root, &configs)?;
    for config in configs {
        let folder = package_around(config, paths);
        let mut loaded = reached.config(config);
        // A config can come from several files.
        for part in named.parts_of(config) {
            let Some(says) = named.by_file.get(part) else { continue };
            setups.open_ends.extend(says.open_end.clone());
            if loaded.is_none() || part != config {
                let nearest = reached.nearest(says, [folder_of(part), folder]);
                loaded = loaded.into_iter().chain(nearest).min_by_key(|(_, depth)| *depth);
            }
        }
        let Some(loaded) = loaded else { continue };
        for path in paths.iter().filter(|path| is_below(folder, path)) {
            let nearest = found.entry(path).or_insert(loaded);
            if loaded.1 < nearest.1 {
                *nearest = loaded;
            }
        }
    }
    for (path, (through, depth)) in found {
        let is_new = depth < max_depth && !is_known(path);
        if is_new && is_test(path)? {
            setups.tests.push(AffectedTest {
                test_path: path.to_owned(),
                impact_depth: depth + 1,
                package_fallback: None,
                loaded_through: Some(through.to_owned()),
            });
        }
    }
    Ok(setups)
}

/// Whether a test runner reads this config. Vitest prefers its own one to that of
/// Vite. `paths` are sorted.
pub(super) fn is_read(config: &str, paths: &[String]) -> bool {
    if !name_of(config).starts_with("vite.config.") {
        return true;
    }
    let of_vitest = join(folder_of(config), "vitest.config.");
    let next = paths.partition_point(|path| *path < of_vitest);
    paths.get(next).is_none_or(|path| !path.starts_with(&of_vitest))
}

/// What configs name, and the files that they import.
struct Named {
    by_file: FxHashMap<String, Says>,
    imported: FxHashMap<String, Vec<String>>,
}

/// What one file says.
#[derive(Default)]
struct Says {
    setups: Vec<String>,
    /// If only running it tells which files it names.
    open_end: Option<String>,
}

impl Says {
    fn add(&mut self, path: &str, kind: &str, name: Option<&str>, target: String, line: u32) {
        if kind == Kind::Setup.as_str() {
            self.setups.push(target);
        } else if kind == Kind::Unknown.as_str() {
            self.open_end = Some(format!(
                "codemap affected: `{path}:{line}` sets `{}` to something that only running it tells. If it loads a file of this change, all tests of this config need it.",
                name.unwrap_or_default()
            ));
        }
    }
}

impl Named {
    fn read(db: &Connection, root: &Path, configs: &[&String]) -> rusqlite::Result<Self> {
        let mut by_file: FxHashMap<String, Says> = FxHashMap::default();
        let sql = "SELECT file_path, kind, name, target, line_start FROM file_loads
            WHERE kind IN ('setup', 'unknown') ORDER BY id";
        let mut found = db.prepare_cached(sql)?;
        let mut found = found.query([])?;
        while let Some(row) = found.next()? {
            let path: String = row.get(0)?;
            let line = row.get::<_, Option<u32>>(4)?.unwrap_or(1);
            let (kind, name) = (row.get_ref(1)?.as_str()?, row.get_ref(2)?.as_str_or_null()?);
            let says = by_file.entry(path.clone()).or_default();
            says.add(&path, kind, name, row.get(3)?, line);
        }
        let mut imported: FxHashMap<String, Vec<String>> = FxHashMap::default();
        let mut imports =
            db.prepare_cached("SELECT to_path FROM dependencies WHERE from_path = ? ORDER BY 1")?;
        for config in configs.iter().filter(|path| is_config(path)) {
            let paths: Vec<String> =
                imports.query_map([config], |row| row.get(0))?.collect::<Result<_, _>>()?;
            // Nothing in such a file says that it is a part of a config, so the
            // index doesn't have what it names.
            for path in paths.iter().filter(|path| !is_config(path)) {
                if by_file.contains_key(path) {
                    continue;
                }
                let text = codemap_disk::read(&root.join(path)).unwrap_or_default();
                let says = by_file.entry(path.clone()).or_default();
                for load in loads_of_config(path, &String::from_utf8_lossy(&text)) {
                    let kind = load.kind.as_str();
                    says.add(path, kind, load.name.as_deref(), load.target, load.line.unwrap_or(1));
                }
            }
            imported.insert((*config).clone(), paths);
        }
        Ok(Self { by_file, imported })
    }

    /// The config itself comes first.
    fn parts_of<'a>(&'a self, config: &'a String) -> impl Iterator<Item = &'a String> {
        std::iter::once(config).chain(self.imported.get(config).into_iter().flatten())
    }
}

/// The files that the change concerns, each with its distance.
struct Reached<'a> {
    files: &'a IndexMap<String, u32>,
    /// `a/b` for `a/b.ts` and `a/b/index.ts`. The first one counts.
    without_ending: FxHashMap<&'a str, (&'a str, u32)>,
}

impl<'a> Reached<'a> {
    fn new(files: &'a IndexMap<String, u32>) -> Self {
        let mut without_ending = FxHashMap::default();
        for (file, depth) in files {
            let start = file.rfind('/').map_or(0, |slash| slash + 1);
            let name = &file[start..];
            if name.starts_with("index.") && start > 0 {
                without_ending.entry(&file[..start - 1]).or_insert((&**file, *depth));
            }
            for (dot, _) in name.match_indices('.') {
                without_ending.entry(&file[..start + dot]).or_insert((&**file, *depth));
            }
        }
        Self { files, without_ending }
    }

    /// The config, if it is one of them itself.
    fn config(&self, path: &str) -> Option<(&'a str, u32)> {
        let (file, depth) = self.files.get_key_value(path)?;
        (name_of(path) != MANIFEST).then_some((file, *depth))
    }

    /// The nearest one that a config loads.
    fn nearest(&self, says: &Says, folders: [&str; 2]) -> Option<(&'a str, u32)> {
        let named = says.setups.iter();
        let files = named.flat_map(|name| folders.iter().filter_map(|at| self.file_of(at, name)));
        files.min_by_key(|(_, depth)| *depth)
    }

    /// `named` may leave out the ending, as an import does.
    fn file_of(&self, folder: &str, named: &str) -> Option<(&'a str, u32)> {
        let path = named.strip_prefix("<rootDir>/").unwrap_or(named);
        if path.is_empty() {
            return None;
        }
        let path = join(folder, path);
        let exact = self.files.get_key_value(&path).map(|(file, depth)| (&**file, *depth));
        exact.or_else(|| self.without_ending.get(&*path).copied())
    }
}

/// The folder of the nearest `package.json`, because a config can be in a folder
/// of its own.
pub(super) fn package_around<'a>(config: &'a str, paths: &[String]) -> &'a str {
    let mut folder = folder_of(config);
    while folder != "." && paths.binary_search(&join(folder, MANIFEST)).is_err() {
        folder = folder_of(folder);
    }
    if folder == "." { "" } else { folder }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_config_names_a_file_in_many_ways() {
        let reached: IndexMap<String, u32> = [("app/test/setup.ts", 2), ("app/env/index.js", 1)]
            .map(|(a, b)| (a.to_owned(), b))
            .into();
        let reached = Reached::new(&reached);
        let file = |named: &str| reached.file_of("app", named).map(|(file, _)| file);
        for named in
            ["./test/setup.ts", "test/setup", "<rootDir>/test/setup.ts", "./test/../test/setup.ts"]
        {
            assert_eq!(file(named), Some("app/test/setup.ts"), "{named}");
        }
        assert_eq!(file("./env"), Some("app/env/index.js"));
        for named in ["jsdom", "./test", "./test/set", ""] {
            assert_eq!(file(named), None, "{named}");
        }
    }
}
