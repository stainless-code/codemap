//! A search of the text in files whose code the index doesn't know: components
//! of other languages, stylesheets, and files with syntax errors. What is found
//! there may be a use.

use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use codemap_db::rusqlite::{self, Connection};
use codemap_impact::Place;
use codemap_modules::package_name;
use codemap_project::{Config, Refusal, git, paths};
use codemap_text::js;
use indexmap::IndexSet;
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};

use super::Problem;
use crate::sql::rows;

const SCRIPT_KINDS: [&str; 4] = [".astro", ".mdx", ".svelte", ".vue"];
const STYLE_KINDS: [&str; 4] = [".css", ".less", ".sass", ".scss"];

/// A text, and in which part of a line it has to be all there is.
pub(crate) struct Sought {
    text: String,
    part: Part,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    Word,
    /// The name of a file in an import.
    File,
    /// The name of a package in an import, also of a stylesheet.
    Package,
}

impl Sought {
    pub(crate) fn word(text: &str) -> Self {
        Self { text: text.to_owned(), part: Part::Word }
    }

    pub(crate) fn file(path: &str) -> Self {
        Self { text: import_name(path).to_owned(), part: Part::File }
    }

    pub(crate) fn package(name: &str) -> Self {
        Self { text: name.to_owned(), part: Part::Package }
    }

    fn is_in(&self, line: &str) -> bool {
        match self.part {
            Part::Word => words(line).any(|word| word == self.text),
            Part::File => strings(line).iter().any(|text| import_name(text) == self.text),
            Part::Package => strings(line)
                .iter()
                .any(|text| package_name(text.strip_prefix('~').unwrap_or(text)) == self.text),
        }
    }
}

pub(crate) struct Unread<'a> {
    config: &'a Config,
    db: &'a Connection,
    changed: &'a IndexSet<String>,
    files: Option<Files>,
    texts: FxHashMap<String, String>,
}

struct Files {
    paths: IndexSet<String>,
    /// The index knows what these import, but nothing else about them.
    with_known_imports: FxHashSet<String>,
}

impl<'a> Unread<'a> {
    pub(crate) fn new(
        config: &'a Config,
        db: &'a Connection,
        changed: &'a IndexSet<String>,
    ) -> Self {
        Self { config, db, changed, files: None, texts: FxHashMap::default() }
    }

    /// The first line in each file with one of these texts.
    pub(crate) fn search(&mut self, wanted: &[Sought]) -> Result<Vec<Place>, Problem> {
        if self.files.is_none() {
            self.files = Some(self.list_files()?);
        }
        let files = self.files.as_ref().expect("listed right above");
        let mut found = Vec::new();
        for file_path in &files.paths {
            let is_style = has_ending(file_path, &STYLE_KINDS);
            let knows_imports = files.with_known_imports.contains(file_path);
            let sought: Vec<&Sought> = wanted
                .iter()
                .filter(|sought| match sought.part {
                    Part::Word => !is_style,
                    Part::File => !is_style && !knows_imports,
                    Part::Package => is_style || !knows_imports,
                })
                .collect();
            if sought.is_empty() {
                continue;
            }
            let text = self.texts.entry(file_path.clone()).or_insert_with(|| {
                let bytes = fs::read(self.config.root.join(file_path)).unwrap_or_default();
                String::from_utf8_lossy(&bytes).into_owned()
            });
            let sought: Vec<&Sought> =
                sought.into_iter().filter(|sought| text.contains(&sought.text)).collect();
            if sought.is_empty() {
                continue;
            }
            let line = text.split('\n').position(|line| sought.iter().any(|one| one.is_in(line)));
            found.extend(line.map(|line| Place {
                file_path: file_path.clone(),
                line_start: codemap_text::count(line) + 1,
            }));
        }
        Ok(found)
    }

    fn list_files(&self) -> Result<Files, Problem> {
        let Config { root, exclude_dir_names, exclude_tracked_dir_names, .. } = self.config;
        let kinds: Vec<&str> = SCRIPT_KINDS.into_iter().chain(STYLE_KINDS).collect();
        let changed =
            self.changed.iter().filter(|path| !paths::is_excluded(path, exclude_dir_names));
        let mut files: Vec<String> = git::list_tracked_files(root)?
            .ok_or_else(|| Refusal("codemap: git ls-files failed.".to_owned()))?
            .into_iter()
            .chain(changed.cloned())
            .filter(|path| {
                has_ending(path, &kinds) && !paths::is_excluded(path, exclude_tracked_dir_names)
            })
            .filter(|path| fs::symlink_metadata(root.join(path)).is_ok_and(|found| found.is_file()))
            .filter(|path| !has_ending(path, &[".mdx"]) || has_import(&root.join(path)))
            .collect();
        files.sort_unstable_by(|a, b| js::compare(a, b));
        let mut paths: IndexSet<String> = files.into_iter().collect();
        // The index has every use in them.
        let read = self.read_paths("SELECT file_path FROM symbols WHERE kind = 'component'")?;
        let read: FxHashSet<String> = read.into_iter().collect();
        paths.retain(|path| !read.contains(path));
        paths.extend(self.read_paths("SELECT DISTINCT file_path FROM parse_errors")?);
        let with_known_imports = self.read_paths(
            "SELECT path FROM import_only_files
             WHERE path NOT IN (SELECT file_path FROM parse_errors)",
        )?;
        Ok(Files { paths, with_known_imports: with_known_imports.into_iter().collect() })
    }

    fn read_paths(&self, sql: &str) -> rusqlite::Result<Vec<String>> {
        rows(self.db, sql, [], |row| row.get(0))
    }
}

fn has_ending(path: &str, endings: &[&str]) -> bool {
    endings.iter().any(|ending| path.ends_with(ending))
}

/// Without one, a page in MDX is only text.
fn has_import(path: &Path) -> bool {
    static IMPORT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?m)^import\s").expect("a valid pattern"));
    fs::read(path).is_ok_and(|bytes| IMPORT.is_match(&String::from_utf8_lossy(&bytes)))
}

/// What an import of a file says at its end: `save` for `src/save/index.ts`.
fn import_name(path: &str) -> &str {
    static ENDING: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\.[cm]?[jt]sx?$").expect("a valid pattern"));
    let path = ENDING.find(path).map_or(path, |ending| &path[..ending.start()]);
    let path = path.strip_suffix("/index").filter(|path| !path.is_empty()).unwrap_or(path);
    let path = path.trim_end_matches('/');
    path.rsplit_once('/').map_or(path, |(_, name)| name)
}

/// The texts in quotes, each up to the next quote of its kind.
fn strings(line: &str) -> Vec<&str> {
    let line = line.split(['\r', '\u{2028}', '\u{2029}']);
    line.flat_map(|part| {
        let mut found = Vec::new();
        let mut at = 0;
        while let Some(start) = part[at..].find(['"', '\'']).map(|start| at + start) {
            let quote = char::from(part.as_bytes()[start]);
            let first = part[start + 1..].chars().next().map_or(1, char::len_utf8);
            let from = (start + 1 + first).min(part.len());
            match part[from..].find(quote) {
                Some(length) => {
                    found.push(&part[start + 1..from + length]);
                    at = from + length + 1;
                }
                None => at = start + 1,
            }
        }
        found
    })
    .collect()
}

fn words(line: &str) -> impl Iterator<Item = &str> {
    static WORD: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[\p{L}\p{N}_$]+").expect("a valid pattern"));
    WORD.find_iter(line).map(|word| word.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_texts_in_quotes() {
        for (line, texts) in [
            (r#"import a from "./a"; import 'b';"#, &["./a", "b"][..]),
            (r#"don't say "no""#, &["no"]),
            (r#"a = "" + "x""#, &["\" + "]),
            ("'é'", &["é"]),
            ("'", &[]),
        ] {
            assert_eq!(strings(line), texts, "{line}");
        }
    }

    #[test]
    fn an_import_can_leave_out_the_ending_and_the_index() {
        for (path, name) in [
            ("src/save.ts", "save"),
            ("./save/index.mjs", "save"),
            ("index.ts", "index"),
            ("/index", "index"),
            ("./a.vue", "a.vue"),
        ] {
            assert_eq!(import_name(path), name, "{path}");
        }
    }
}
