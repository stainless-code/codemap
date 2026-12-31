//! What a test runner loads for every test: its config, and the files that the
//! config names. No test imports them, so a change in one, or in what it
//! imports, reaches the tests below the config.

use std::path::Path;
use std::sync::LazyLock;

use codemap_modules::paths::{folder_of, join, name_of};
use codemap_project::paths::is_below;
use indexmap::IndexMap;
use regex::Regex;
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use serde_json::Value;

use super::AffectedTest;
use super::configs::settings_in;
use crate::sql::rows;

const MANIFEST: &str = "package.json";
/// Such as `vitest.config.mts` or `jest.config.js`.
const CONFIGS: [&str; 8] = [
    "vitest.config.",
    "vitest.workspace.",
    "vite.config.",
    "jest.config.",
    "jest.preset.",
    "karma.conf.",
    "ava.config.",
    ".mocharc.",
];
/// The same, as fields of a `package.json`.
const FIELDS: [&str; 3] = ["jest", "mocha", "ava"];

/// Settings that name files or packages.
const SETTINGS: &str = r"\b(setupFiles\w*|globalSetup|globalTeardown|testEnvironment|snapshotSerializers)\s*:\s*([^\n,]*)";
/// Behind them, a script names what Node or a test tool loads first.
const FLAGS: [&str; 5] = ["--import", "--require", "-r", "--loader", "--experimental-loader"];

/// Settings that choose files, and load none.
const CHOICES: [&str; 15] = [
    "thresholds",
    "include",
    "exclude",
    "includeSource",
    "testMatch",
    "testRegex",
    "testPathIgnorePatterns",
    "collectCoverageFrom",
    "coveragePathIgnorePatterns",
    "modulePathIgnorePatterns",
    "watchPathIgnorePatterns",
    "transformIgnorePatterns",
    "forceRerunTriggers",
    "spec",
    "files",
];

/// Settings that give a name to a file. Only an import of the name loads it.
pub(super) const ALIASES: [&str; 2] = ["alias", "moduleNameMapper"];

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
    let mut found: IndexMap<&str, (String, u32)> = IndexMap::new();
    let mut configs_with_parts = Vec::new();
    for config in configs(paths) {
        // A config can come from several files.
        let sql = "SELECT to_path FROM dependencies WHERE from_path = ? ORDER BY 1";
        let mut parts: Vec<String> = rows(db, sql, [config], |row| row.get(0))?;
        parts.insert(0, config.clone());
        configs_with_parts.push((package_around(config, paths), parts));
    }
    let looked = codemap_disk::map(&configs_with_parts, |(folder, parts)| {
        let texts = parts.iter().enumerate().map(|(at, part)| {
            let text = Text::read(root, part);
            (text.open_end(), text.loads(at == 0, folder, reached))
        });
        texts.collect::<Vec<_>>()
    });
    for ((folder, _), looked) in configs_with_parts.iter().zip(looked) {
        let mut loaded: Option<(String, u32)> = None;
        for (open_end, nearest) in looked {
            setups.open_ends.extend(open_end);
            loaded = loaded.into_iter().chain(nearest).min_by_key(|(_, depth)| *depth);
        }
        let Some(loaded) = loaded else { continue };
        for path in paths.iter().filter(|path| is_below(folder, path)) {
            let nearest = found.entry(path).or_insert_with(|| loaded.clone());
            if loaded.1 < nearest.1 {
                nearest.clone_from(&loaded);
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
                loaded_through: Some(through),
            });
        }
    }
    Ok(setups)
}

pub(super) fn configs(paths: &[String]) -> impl Iterator<Item = &String> {
    let of_vitest = |path: &&String| name_of(path).starts_with("vitest.config.");
    let with_vitest: FxHashSet<&str> =
        paths.iter().filter(of_vitest).map(|path| folder_of(path)).collect();
    paths.iter().filter(move |path| {
        let name = name_of(path);
        // Vitest prefers its own one.
        let is_ignored = name.starts_with("vite.config.") && with_vitest.contains(folder_of(path));
        name == MANIFEST || CONFIGS.iter().any(|start| name.starts_with(start)) && !is_ignored
    })
}

/// A config, or a file that it imports.
struct Text<'a> {
    path: &'a str,
    text: String,
}

impl<'a> Text<'a> {
    fn read(root: &Path, path: &'a str) -> Self {
        let bytes = codemap_disk::read(&root.join(path)).unwrap_or_default();
        Self { path, text: String::from_utf8_lossy(&bytes).into_owned() }
    }

    fn is_manifest(&self) -> bool {
        name_of(self.path) == MANIFEST
    }

    /// The nearest of the reached files that it loads. The config can be one
    /// itself.
    fn loads(
        &self,
        is_config: bool,
        package: &str,
        reached: &IndexMap<String, u32>,
    ) -> Option<(String, u32)> {
        if is_config
            && !self.is_manifest()
            && let Some(depth) = reached.get(self.path)
        {
            return Some((self.path.to_owned(), *depth));
        }
        let folders = [folder_of(self.path), package];
        let named = self.named();
        let files = named
            .iter()
            .flat_map(|named| folders.iter().filter_map(|folder| file_of(folder, named, reached)));
        files.min_by_key(|(_, depth)| *depth).map(|(file, depth)| (file.to_owned(), depth))
    }

    fn named(&self) -> Vec<String> {
        let words = || self.text.split_ascii_whitespace();
        if [".yml", ".yaml"].iter().any(|ending| self.path.ends_with(ending)) {
            return words().map(|word| word.trim_matches(['"', '\'', ',']).to_owned()).collect();
        }
        if !self.is_manifest() {
            let settings = settings_in(&self.text).into_iter();
            let loads = settings.filter(|one| !one.is_below(&CHOICES) && !one.is_below(&ALIASES));
            return loads.map(|one| one.text.to_owned()).collect();
        }
        let is_about_tests = FIELDS.iter().chain(&FLAGS).any(|word| self.text.contains(word));
        let mut named = Vec::new();
        if is_about_tests && let Ok(fields) = serde_json::from_str::<Value>(&self.text) {
            for field in FIELDS {
                add_texts(&fields[field], &mut named);
            }
            let scripts = fields["scripts"].as_object().into_iter().flatten();
            for (_, script) in scripts.filter(|(name, _)| name.contains("test")) {
                named.extend(script.as_str().into_iter().flat_map(loaded_by_script));
            }
        }
        named
    }

    /// If only running it tells which files it names.
    fn open_end(&self) -> Option<String> {
        static VALUE: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(SETTINGS).expect("a valid pattern"));
        let setting = VALUE.captures_iter(&self.text).find(|found| {
            let value = found[2].trim_ascii();
            let is_list = value.starts_with('[');
            let is_name = value.trim_end_matches(['}', ' ', ';', ')']);
            let is_declared = || {
                ["const", "let", "var"]
                    .iter()
                    .any(|kind| self.text.contains(&format!("{kind} {is_name}")))
            };
            let is_plain = value.contains(['"', '\'', '`'])
                || is_list
                || value.is_empty()
                || ["undefined", "null", "true", "false"].contains(&is_name);
            !is_plain && !is_declared()
        })?;
        let line = self.text[..setting.get(0)?.start()].matches('\n').count() + 1;
        Some(format!(
            "codemap affected: `{}:{line}` sets `{}` to something that only running it tells. If it loads a file of this change, all tests of this config need it.",
            self.path, &setting[1]
        ))
    }
}

fn loaded_by_script(script: &str) -> Vec<String> {
    let plain = |word: &str| word.trim_matches(['"', '\'', '\\']).to_owned();
    let words: Vec<String> = script.split_ascii_whitespace().map(plain).collect();
    let mut named = Vec::new();
    for (at, word) in words.iter().enumerate() {
        let (flag, value) = word.split_once('=').map_or((&**word, None), |(a, b)| (a, Some(b)));
        // Also `NODE_OPTIONS="--import ./a.mjs"`.
        let flag = if flag == "NODE_OPTIONS" { value.unwrap_or(flag) } else { flag };
        if FLAGS.contains(&flag.trim_matches(['"', '\''])) {
            let value = value.filter(|value| !value.contains('-') || value.contains('/'));
            named.extend(value.map(plain).or_else(|| words.get(at + 1).cloned()));
        }
    }
    named
}

fn add_texts(value: &Value, texts: &mut Vec<String>) {
    match value {
        Value::String(text) => texts.push(text.clone()),
        Value::Array(values) => values.iter().for_each(|value| add_texts(value, texts)),
        Value::Object(fields) => {
            let is_other = |key: &str| CHOICES.contains(&key) || ALIASES.contains(&key);
            let loads = fields.iter().filter(|(key, _)| !is_other(key));
            loads.for_each(|(_, value)| add_texts(value, texts));
        }
        _ => {}
    }
}

/// `named` may leave out the ending, as an import does.
fn file_of<'a>(
    folder: &str,
    named: &str,
    reached: &'a IndexMap<String, u32>,
) -> Option<(&'a str, u32)> {
    let path = named.strip_prefix("<rootDir>/").unwrap_or(named);
    if path.is_empty() || path.contains('*') || !path.contains(['.', '/']) {
        return None;
    }
    let path = join(folder, path);
    if let Some((file, depth)) = reached.get_key_value(&path) {
        return Some((file, *depth));
    }
    let is_it = |file: &str| {
        file.strip_prefix(&*path).is_some_and(|rest| {
            rest.starts_with('.') && !rest.contains('/') || rest.starts_with("/index.")
        })
    };
    reached.iter().find(|(file, _)| is_it(file)).map(|(file, depth)| (&**file, *depth))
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
        let file = |named: &str| file_of("app", named, &reached).map(|(file, _)| file);
        for named in
            ["./test/setup.ts", "test/setup", "<rootDir>/test/setup.ts", "./test/../test/setup.ts"]
        {
            assert_eq!(file(named), Some("app/test/setup.ts"), "{named}");
        }
        assert_eq!(file("./env"), Some("app/env/index.js"));
        for named in ["test/*.ts", "jsdom", "./test", "./test/set", ""] {
            assert_eq!(file(named), None, "{named}");
        }
    }
}
