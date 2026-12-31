//! `unused-imports` and `migrate-import-source` find import statements. What
//! has to be written there only shows in the file itself.

mod names;
mod sources;
mod unused;

use codemap_js::has_script_parts;
use codemap_modules::Modules;
use codemap_text::hash;
use rustc_hash::FxHashMap;
use serde_json::Value;

pub(crate) use sources::escape;

use crate::Problem;
use crate::ask::Ask;
use crate::rows::{Row, text, whole_number};
use crate::target::Root;
use sources::ImportSources;
use unused::UnusedImports;

/// Import statements to be changed.
pub(crate) const RECIPES: [&str; 2] = ["unused-imports", "migrate-import-source"];

/// Can't be in any file, so `apply` refuses the row.
const IN_NO_FILE: &str = "\0codemap-stale-row";

/// Who asks for the rows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum For {
    /// A file that changed since the index has no rows.
    Reading,
    /// It has rows that `apply` refuses, with the reason.
    Applying,
    /// Git has the text, which can have other line ends than the one in the index.
    /// A file without a text is an error.
    OldCommit,
}

pub(crate) struct Fill<'a> {
    pub(crate) ask: &'a Ask<'a>,
    pub(crate) root: Root<'a>,
    pub(crate) modules: &'a dyn Fn() -> &'a Modules,
    pub(crate) reader: For,
}

impl<'a> Fill<'a> {
    /// Fills `before_pattern` and `after_pattern`. A statement over several
    /// lines gives a row for each line that changes.
    pub(crate) fn rows(&self, recipe: &str, rows: Vec<Row>) -> Result<Vec<Row>, Problem> {
        let needed: &[&str] =
            if recipe == RECIPES[0] { &["edit_kind", "edit_payload"] } else { &["before_pattern"] };
        // Rows that somebody grouped or cut are no edits any more.
        if !rows.iter().all(|row| needed.iter().all(|name| row.contains_key(*name))) {
            return Ok(rows);
        }
        let mut files: FxHashMap<String, File> = FxHashMap::default();
        let mut filled = Vec::new();
        for row in rows {
            let path = text(&row, "file_path").unwrap_or_default().to_owned();
            let line = row.get("line_start").and_then(whole_number).filter(|line| *line > 0);
            let Some(line) = line.filter(|_| !path.is_empty()) else { continue };
            let file = files.entry(path.clone()).or_insert_with(|| self.open(recipe, &path));
            match file {
                File::Changed(text) if self.reader == For::Applying => {
                    filled.push(refused(&row, line, text.as_deref()));
                }
                File::Unknown | File::Changed(_) if self.reader == For::OldCommit => {
                    return Err(Problem::Refused(format!(
                        "the text of `{path}` at that commit can't be read, so rows would be missing."
                    )));
                }
                File::Unknown | File::Changed(_) => {}
                File::NotEdited if self.reader == For::Applying => {}
                File::NotEdited => filled.push(without_edit_columns(&row)),
                File::Unused(unused) => filled.extend(unused.rows(&row, line)),
                File::Sources(sources) => filled.extend(sources.rows(&row, line)),
            }
        }
        // The recipe sorts its rows by file.
        let of_files = filled.chunk_by_mut(|a, b| text(a, "file_path") == text(b, "file_path"));
        for rows in of_files {
            let path = text(&rows[0], "file_path").unwrap_or_default();
            if let Some(File::Unused(unused)) = files.get(path) {
                unused.keep_module(rows);
            }
        }
        Ok(filled)
    }

    fn open(&self, recipe: &str, path: &str) -> File<'a> {
        let hashes = self.ask.texts("SELECT content_hash FROM files WHERE path = ?", [path]);
        let Some(indexed) = hashes.first() else { return File::Unknown };
        let found = self.root.find(path).ok();
        let Some(text) =
            found.and_then(|found| crate::sources::read_text(self.root.real, &found.path))
        else {
            return File::Changed(None);
        };
        if self.reader != For::OldCommit && hash(&text) != *indexed {
            return File::Changed(Some(text));
        }
        if self.ask.unfollowed_language(path).is_some() {
            return File::NotEdited;
        }
        if recipe == RECIPES[0] {
            let has_jsx = !has_script_parts(path)
                && self.ask.has("SELECT 1 FROM jsx_elements WHERE file_path = ?", [path]);
            let jsx = || (self.modules)().jsx_for(path);
            File::Unused(UnusedImports::of(path, text, self.modules, has_jsx.then_some(&jsx)))
        } else {
            File::Sources(ImportSources::of(path, &text))
        }
    }
}

enum File<'a> {
    /// The index doesn't have it.
    Unknown,
    /// With its text now, if it is still there.
    Changed(Option<String>),
    /// Codemap only reads files of this language.
    NotEdited,
    Unused(UnusedImports<'a>),
    Sources(ImportSources),
}

/// The columns named `edit_*` are only for this crate.
fn without_edit_columns(row: &Row) -> Row {
    let kept = row.iter().filter(|(name, _)| !name.starts_with("edit_"));
    kept.map(|(name, value)| (name.clone(), value.clone())).collect()
}

fn refused(row: &Row, line: u64, text: Option<&str>) -> Row {
    let index = usize::try_from(line).unwrap_or(usize::MAX) - 1;
    let found = text.and_then(|text| text.split('\n').nth(index)).unwrap_or_default();
    let found = found.strip_suffix('\r').unwrap_or(found);
    let mut row = without_edit_columns(row);
    row.insert("line_start".to_owned(), line.into());
    let before = if found.is_empty() { IN_NO_FILE } else { found };
    set(&mut row, &[("before_pattern", before.into()), ("after_pattern", "".into())]);
    row
}

fn set(row: &mut Row, columns: &[(&str, Value)]) {
    for (name, value) in columns {
        row.insert((*name).to_owned(), value.clone());
    }
}
