//! The files and folders that a question names.

use std::path::Path;

use codemap_project::{DiskSpelling, paths};
use codemap_recipes::{FILE_PARAMS, Plan, Values};
use codemap_text::js;
use serde_json::Value;

/// Between several paths, beside line breaks.
const SEPARATOR: char = '\u{1e}';

/// Why something that the question names isn't read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoteKind {
    OutsideRoot,
    LinkOutside,
    Link,
    Missing,
    Folder,
    /// No file starts with it.
    EmptyPrefix,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Note {
    pub kind: NoteKind,
    pub value: String,
}

#[derive(Debug, Default)]
pub(crate) struct Anchors {
    /// Everything that is named, each once.
    pub(crate) named: Vec<String>,
    pub(crate) files: Vec<String>,
    /// Files that aren't there, perhaps not any more.
    pub(crate) gone: Vec<String>,
    /// Starts of paths, with the wildcards of `LIKE`.
    pub(crate) prefixes: Vec<String>,
    pub(crate) notes: Vec<Note>,
}

impl Anchors {
    pub(crate) fn read(root: &Path, values: &Values, plan: Option<&Plan>) -> Self {
        let mut anchors = Self::default();
        let spelling = DiskSpelling::of(root);
        for (name, value) in values {
            let is_prefix = plan.is_some_and(|plan| plan.prefix_params.contains(name));
            if !is_prefix && !FILE_PARAMS.contains(&&**name) && name != "target" {
                continue;
            }
            let text = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            for path in text.split([SEPARATOR, '\r', '\n']).map(js::trim) {
                if path.is_empty() || anchors.named.iter().any(|named| named == path) {
                    continue;
                }
                anchors.named.push(path.to_owned());
                if is_prefix {
                    anchors.add_prefix(root, path);
                } else {
                    anchors.add_file(root, path, spelling.as_ref());
                }
            }
        }
        anchors
    }

    fn add_prefix(&mut self, root: &Path, path: &str) {
        let is_outside =
            Path::new(path).is_absolute() || !paths::resolve(root, path).starts_with(root);
        if is_outside {
            self.note(NoteKind::OutsideRoot, path);
        } else {
            self.prefixes.push(path.to_owned());
        }
    }

    fn add_file(&mut self, root: &Path, path: &str, spelling: Option<&DiskSpelling>) {
        let place = paths::resolve(root, path);
        let found = paths::below(root, &place)
            .or_else(|| paths::below(&paths::canonical(root), &paths::canonical(&place)));
        let Some(found) = found else { return self.note(NoteKind::OutsideRoot, path) };
        let found = spelling.map_or_else(|| found.clone(), |spelling| spelling.spell(&found));
        if !place.exists() {
            self.note(NoteKind::Missing, path);
            self.gone.push(found);
        } else if !paths::canonical(&place).starts_with(paths::canonical(root)) {
            self.note(NoteKind::LinkOutside, path);
        } else if found.is_empty() {
            self.note(NoteKind::Folder, path);
        } else {
            let mut links = paths::LinkFree::default();
            match links.metadata(root, &found) {
                None => self.note(NoteKind::Link, path),
                Some(entry) if entry.is_file() => self.files.push(found),
                Some(_) => self.note(NoteKind::Folder, &found),
            }
        }
    }

    pub(crate) fn note(&mut self, kind: NoteKind, value: &str) {
        self.notes.push(Note { kind, value: value.to_owned() });
    }

    /// Whether nothing that is named can be read.
    pub(crate) fn are_rejected(&self) -> bool {
        self.files.is_empty() && self.prefixes.is_empty()
    }
}

/// `path LIKE prefix || '%'` of SQLite: only the letters A to Z ignore case.
pub(crate) fn starts_with(path: &str, prefix: &str) -> bool {
    let mut pieces = prefix.split('%');
    let Some(rest) = pieces.next().and_then(|first| after(path, first)) else {
        return false;
    };
    pieces
        .try_fold(rest, |rest, piece| {
            let mut starts = rest.char_indices().map(|(at, _)| at).chain([rest.len()]);
            starts.find_map(|at| after(&rest[at..], piece))
        })
        .is_some()
}

/// What follows `piece` at the start of `path`. `_` is any letter.
fn after<'p>(path: &'p str, piece: &str) -> Option<&'p str> {
    let mut letters = path.chars();
    piece
        .chars()
        .all(|wanted| {
            letters
                .next()
                .is_some_and(|letter| wanted == '_' || wanted.eq_ignore_ascii_case(&letter))
        })
        .then_some(letters.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prefix_works_as_in_sqlite() {
        let db = rusqlite::Connection::open_in_memory().unwrap();
        for prefix in ["src/", "SRC", "s_c/", "%.ts", "É", "é", "a%b", "", "src/a.ts1", "_"] {
            for path in ["src/a.ts", "é.ts", "É.ts", "a/b", "ab", "x"] {
                let like: bool = db
                    .query_row("SELECT ?1 LIKE ?2 || '%'", [path, prefix], |row| row.get(0))
                    .unwrap();
                assert_eq!(starts_with(path, prefix), like, "{path} {prefix}");
            }
        }
    }
}
