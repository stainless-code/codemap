//! Symbols with their code, as much as an answer has room for.

use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use codemap_project::paths::{self, LinkFree};
use codemap_text::has_name_in_line;
use codemap_text::js::{first_units, utf16_len};
use indexmap::IndexMap;
use rusqlite::{Connection, OptionalExtension, params_from_iter};
use schemars::JsonSchema;
use serde::Serialize;

use crate::line_code::hash_of;
use crate::member_name::split_member_name;
use crate::sql::{is_false, rows};
use crate::walk::looks_like_directory;

/// A definition.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
pub struct SymbolMatch {
    pub name: String,
    pub kind: String,
    pub file_path: String,
    pub line_start: u32,
    pub line_end: u32,
    pub signature: String,
    /// The line of the name, which can be below `line_start`.
    pub name_line: u32,
    pub name_column_start: u32,
    /// The first column behind it.
    pub name_column_end: u32,
    pub is_exported: u8,
    pub parent_name: Option<String>,
    pub visibility: Option<String>,
}

/// A definition with its code.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct Snippet {
    #[serde(flatten)]
    pub symbol: SymbolMatch,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// The file changed after the last index. There is no `source` if the name
    /// isn't in its line any more.
    pub stale: bool,
    pub missing: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub source_truncated: bool,
}

/// The definitions of `save` or `Store.save`, in the order of the files.
/// `in_path` is a file or a folder.
pub fn find_symbols(
    db: &Connection,
    name: &str,
    kind: Option<&str>,
    in_path: Option<&str>,
) -> rusqlite::Result<Vec<SymbolMatch>> {
    let found = select_symbols(db, name, None, kind, in_path)?;
    match split_member_name(name).filter(|_| found.is_empty()) {
        Some(member) => select_symbols(db, member.name, Some(member.holder), kind, in_path),
        None => Ok(found),
    }
}

fn select_symbols(
    db: &Connection,
    name: &str,
    holder: Option<&str>,
    kind: Option<&str>,
    in_path: Option<&str>,
) -> rusqlite::Result<Vec<SymbolMatch>> {
    let mut conditions = vec!["name = ?"];
    let mut values = vec![name.to_owned()];
    let mut add = |condition, value: String| {
        conditions.push(condition);
        values.push(value);
    };
    if let Some(holder) = holder {
        add("parent_name = ?", holder.to_owned());
    }
    if let Some(kind) = kind.filter(|kind| !kind.is_empty()) {
        add("kind = ?", kind.to_owned());
    }
    match in_path.filter(|path| !path.is_empty()) {
        Some(path) if looks_like_directory(path) => {
            let folder = path.strip_suffix('/').unwrap_or(path);
            add("file_path LIKE ? ESCAPE '\\'", format!("{}/%", escape_like(folder)));
        }
        Some(path) => add("file_path = ?", path.to_owned()),
        None => {}
    }
    let sql = format!(
        "SELECT name, kind, file_path, line_start, line_end, signature, name_line,
                name_column_start, name_column_end, is_exported, parent_name, visibility
         FROM symbols WHERE {}
         ORDER BY file_path, line_start",
        conditions.join(" AND ")
    );
    rows(db, &sql, params_from_iter(values), |row| {
        Ok(SymbolMatch {
            name: row.get(0)?,
            kind: row.get(1)?,
            file_path: row.get(2)?,
            line_start: row.get(3)?,
            line_end: row.get(4)?,
            signature: row.get(5)?,
            name_line: row.get(6)?,
            name_column_start: row.get(7)?,
            name_column_end: row.get(8)?,
            is_exported: row.get(9)?,
            parent_name: row.get(10)?,
            visibility: row.get(11)?,
        })
    })
}

fn escape_like(text: &str) -> String {
    let mut escaped = String::new();
    for c in text.chars() {
        if matches!(c, '\\' | '_' | '%') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

/// Reads each file once.
pub struct SourceReader<'a> {
    db: &'a Connection,
    root: PathBuf,
    link_free: LinkFree,
    files: IndexMap<String, Option<Rc<SourceFile>>>,
}

struct SourceFile {
    text: String,
    is_stale: bool,
}

impl<'a> SourceReader<'a> {
    pub fn new(db: &'a Connection, root: &Path) -> Self {
        Self {
            db,
            root: paths::canonical(root),
            link_free: LinkFree::default(),
            files: IndexMap::new(),
        }
    }

    pub fn read(&mut self, symbol: SymbolMatch) -> rusqlite::Result<Snippet> {
        let file = if let Some(known) = self.files.get(&symbol.file_path) {
            known.clone()
        } else {
            let file = self.open(&symbol.file_path)?.map(Rc::new);
            self.files.insert(symbol.file_path.clone(), file.clone());
            file
        };
        // Old lines can hold the code of another symbol by now.
        let line = symbol.name_line.max(symbol.line_start);
        let is_there =
            |file: &SourceFile| !file.is_stale || has_name_in_line(&file.text, line, &symbol.name);
        let source =
            file.as_deref().filter(|file| is_there(file)).map(|file| lines_of(&file.text, &symbol));
        Ok(Snippet {
            symbol,
            source,
            stale: file.as_ref().is_none_or(|file| file.is_stale),
            missing: file.is_none(),
            source_truncated: false,
        })
    }

    fn open(&mut self, path: &str) -> rusqlite::Result<Option<SourceFile>> {
        let place = self.root.join(path);
        // A link may lead to another file of the project, but not out of it.
        let is_inside = self.link_free.is_file(&self.root, path)
            || paths::canonical(&place).starts_with(&self.root);
        let Some(bytes) = is_inside.then(|| fs::read(place).ok()).flatten() else {
            return Ok(None);
        };
        let text = String::from_utf8_lossy(&bytes).into_owned();
        let indexed: Option<String> = self
            .db
            .prepare_cached("SELECT content_hash FROM files WHERE path = ?")?
            .query_row([path], |row| row.get(0))
            .optional()?;
        let is_stale = indexed.is_some_and(|indexed| indexed != hash_of(&text));
        Ok(Some(SourceFile { text, is_stale }))
    }
}

fn lines_of(text: &str, symbol: &SymbolMatch) -> String {
    let before = symbol.line_start.saturating_sub(1) as usize;
    let lines = text.split('\n').take(symbol.line_end as usize).skip(before);
    lines.collect::<Vec<_>>().join("\n")
}

/// How much code an answer shows: less in a large project, where a question has
/// more results.
pub(crate) fn snippet_budget(db: &Connection) -> rusqlite::Result<u32> {
    let files: u32 = db.query_row("SELECT COUNT(*) FROM files", [], |row| row.get(0))?;
    Ok(match files {
        0..=500 => 15_000,
        501..=5000 => 10_000,
        _ => 6_000,
    })
}

/// As many as fit, and whether all do. If not even the first one does, it is cut.
pub(crate) fn within_source_budget(snippets: Vec<Snippet>, budget: u32) -> (Vec<Snippet>, bool) {
    let mut used = 0;
    let mut taken: Vec<Snippet> = Vec::new();
    for mut snippet in snippets {
        let length = snippet.source.as_deref().map_or(0, utf16_len);
        if used + length > budget {
            if let Some(source) = snippet.source.as_deref().filter(|_| taken.is_empty()) {
                let mut cut = first_units(source, budget);
                if cut.ends_with(char::REPLACEMENT_CHARACTER) && !source.starts_with(&cut) {
                    cut.pop();
                }
                snippet.source = Some(cut);
                snippet.source_truncated = true;
                taken.push(snippet);
            }
            return (taken, true);
        }
        used += length;
        taken.push(snippet);
    }
    (taken, false)
}

/// The length as JSON, which is what an answer takes of the reader's room.
pub(crate) fn json_length(item: &impl Serialize) -> f64 {
    f64::from(utf16_len(&crate::sql::json(item)))
}

/// The first items that fit as JSON, at least one, and how much they take. Asks
/// for no more of them than it has to.
pub(crate) fn within_budget<T: Serialize>(
    items: impl IntoIterator<Item = rusqlite::Result<T>>,
    budget: f64,
) -> rusqlite::Result<(Vec<T>, f64)> {
    let mut taken = Vec::new();
    let mut chars = 0.0;
    for item in items {
        let item = item?;
        let length = json_length(&item) + 1.0;
        if !taken.is_empty() && chars + length > budget {
            break;
        }
        taken.push(item);
        chars += length;
    }
    Ok((taken, chars))
}

/// The start of a text that takes at most `most` as JSON.
pub(crate) fn cut_to_json_length(text: &str, most: f64) -> String {
    let mut used = 0.0;
    let mut buffer = [0; 4];
    let end = text.char_indices().find(|(_, c)| {
        used += json_length(&&*c.encode_utf8(&mut buffer)) - 2.0;
        used > most
    });
    text[..end.map_or(text.len(), |(index, _)| index)].to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_text_is_cut_by_its_length_as_json() {
        assert_eq!(cut_to_json_length("a\nb", 2.0), "a");
        assert_eq!(cut_to_json_length("a\nb", 3.0), "a\n");
        assert_eq!(cut_to_json_length("a😀b", 2.0), "a");
        assert_eq!(cut_to_json_length("ab", -1.0), "");
    }

    #[test]
    fn a_large_project_gets_less_code() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE files (path)").unwrap();
        let mut budget_with = |files: u32| {
            db.execute_batch("DELETE FROM files").unwrap();
            let add = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
                       INSERT INTO files SELECT i FROM n";
            db.execute(add, [files]).unwrap();
            snippet_budget(&db).unwrap()
        };
        assert_eq!([500, 501, 5000, 5001].map(&mut budget_with), [15_000, 10_000, 10_000, 6_000]);
    }

    #[test]
    fn only_the_first_code_is_cut() {
        let snippet = |source: &str| Snippet {
            symbol: SymbolMatch {
                name: String::new(),
                kind: String::new(),
                file_path: String::new(),
                line_start: 1,
                line_end: 1,
                signature: String::new(),
                name_line: 1,
                name_column_start: 0,
                name_column_end: 0,
                is_exported: 0,
                parent_name: None,
                visibility: None,
            },
            source: Some(source.to_owned()),
            stale: false,
            missing: false,
            source_truncated: false,
        };
        let within = |sources: &[&str], budget| {
            let all = sources.iter().map(|source| snippet(source)).collect();
            let (taken, truncated) = within_source_budget(all, budget);
            let taken = taken.into_iter().map(|one| (one.source.unwrap(), one.source_truncated));
            (taken.collect::<Vec<_>>(), truncated)
        };
        let whole = |text: &str| (text.to_owned(), false);
        assert_eq!(within(&["abc", "de"], 5), (vec![whole("abc"), whole("de")], false));
        assert_eq!(within(&["aaaa", "bbbb", "c"], 6), (vec![whole("aaaa")], true));
        assert_eq!(within(&["abcdef"], 4), (vec![("abcd".to_owned(), true)], true));
        // Half of a character is none.
        assert_eq!(within(&["ab😀cd"], 3), (vec![("ab".to_owned(), true)], true));
    }

    #[test]
    fn the_first_item_always_fits() {
        let items = || ["abc", "d"].map(Ok);
        assert_eq!(within_budget(items(), 1.0), Ok((vec!["abc"], 6.0)));
        assert_eq!(within_budget(items(), 10.0), Ok((vec!["abc", "d"], 10.0)));
    }
}
