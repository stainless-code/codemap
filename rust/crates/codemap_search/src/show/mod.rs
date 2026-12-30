//! `show`: where a symbol is declared, and its code.

mod member;
mod mentions;
mod query;

use std::path::Path;
use std::rc::Rc;
use std::{error, fmt};

use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection, OptionalExtension, params_from_iter};
use codemap_project::paths;
use codemap_text::{has_name_in_line, js};
use indexmap::IndexMap;
use rustc_hash::FxHashMap;
use schemars::JsonSchema;
use serde::Serialize;

pub use member::{split_member_name, why_no_member};
pub use query::{Query, read_typed_query};

use crate::files;

/// What is asked for: a name, or a query.
#[derive(Clone, Debug, Default)]
pub struct Asked {
    pub name: Option<String>,
    pub query: Option<String>,
    /// Only with a name.
    pub kind: Option<String>,
    /// Only with a name.
    pub in_path: Option<String>,
}

#[derive(Clone, Debug)]
pub enum Lookup {
    Name { name: String, kind: Option<String>, in_path: Option<String> },
    Query(Query),
}

/// Why it can't be asked. The words are those for servers.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Invalid {
    Nothing,
    Both,
    FilterWithQuery,
    Query(String),
}

impl fmt::Display for Invalid {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str(match self {
            Self::Nothing => "name or query is required.",
            Self::Both => "pass either name or query, not both.",
            Self::FilterWithQuery => {
                "kind / in apply to exact-name lookup only; use kind: / path: / in: inside query."
            }
            Self::Query(problem) => problem,
        })
    }
}

impl error::Error for Invalid {}

/// A definition, with its code if it was asked for.
#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "ShowMatch")]
pub struct Match {
    pub name: String,
    pub kind: String,
    pub file_path: String,
    pub line_start: u32,
    pub line_end: u32,
    pub signature: String,
    /// Can be below `line_start`.
    pub name_line: u32,
    pub name_column_start: u32,
    pub name_column_end: u32,
    pub is_exported: u8,
    pub parent_name: Option<String>,
    pub visibility: Option<String>,
    #[serde(flatten)]
    pub source: Option<Source>,
}

impl Match {
    fn place(&self) -> (&str, u32, u32, u32) {
        (&self.file_path, self.line_start, self.name_line, self.name_column_start)
    }
}

/// The lines of a symbol, as the file has them now.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "ShowSource")]
pub struct Source {
    #[serde(rename = "source", skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// The file changed since it was indexed. There is no `source` if the name
    /// isn't in its line any more.
    pub stale: bool,
    pub missing: bool,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "ShowAnswer")]
pub struct Answer {
    pub matches: Vec<Match>,
    /// Why there is no match, if the index knows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disambiguation: Option<Disambiguation>,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct Disambiguation {
    pub n: usize,
    pub by_kind: IndexMap<String, usize>,
    pub files: Vec<String>,
    pub hint: &'static str,
}

const COLUMNS: &str = "name, kind, file_path, line_start, line_end, signature,
                      name_line, name_column_start, name_column_end, is_exported, parent_name,
                      visibility";

/// SQL with `?`, and the texts for them.
struct Sql {
    conditions: Vec<&'static str>,
    values: Vec<String>,
}

impl Lookup {
    pub fn new(asked: Asked, root: &Path) -> Result<Self, Invalid> {
        let given = |text: Option<String>| text.filter(|text| !text.is_empty());
        let Asked { name, query, kind, in_path } = asked;
        match (given(name), given(query)) {
            (Some(_), Some(_)) => Err(Invalid::Both),
            (None, None) => Err(Invalid::Nothing),
            (None, Some(_)) if kind.is_some() || in_path.is_some() => Err(Invalid::FilterWithQuery),
            (None, Some(query)) => Query::read(&query)
                .map(|query| Self::Query(query.below(root)))
                .map_err(Invalid::Query),
            (Some(name), None) => Ok(Self::Name {
                name,
                kind: given(kind),
                in_path: given(in_path).map(|path| below(root, &path)),
            }),
        }
    }

    /// The SQL of a query, with its values, to read or to run.
    pub fn to_sql(&self) -> String {
        let sql = self.sql();
        let mut values = sql.values.iter();
        let quoted = |value: &String| format!("'{}'", value.replace('\'', "''"));
        let mut text = String::new();
        for part in sql.text().split_inclusive('?') {
            match part.strip_suffix('?') {
                Some(before) => {
                    text += before;
                    text += &values.next().map_or_default(quoted);
                }
                None => text += part,
            }
        }
        text
    }

    fn sql(&self) -> Sql {
        let mut sql = Sql { conditions: Vec::new(), values: Vec::new() };
        let query = match self {
            Self::Name { name, kind, in_path } => {
                sql.add("name = ?", name);
                sql.filter(kind.as_deref(), in_path.as_deref());
                return sql;
            }
            Self::Query(query) => query,
        };
        if let Some(name) = query.exact_name() {
            sql.add("name = ?", name);
            return sql;
        }
        if let Some(kind) = &query.kind {
            sql.add("kind = ?", kind);
        }
        for name in &query.names {
            let pattern = if name.contains('%') {
                name.split('%').map(escaped).collect::<Vec<_>>().join("%")
            } else {
                format!("%{}%", escaped(name))
            };
            sql.add(r"name LIKE ? ESCAPE '\'", &pattern);
        }
        for word in &query.words {
            sql.add(r"name LIKE ? ESCAPE '\'", &format!("%{}%", escaped(word)));
        }
        sql.filter(None, query.path.as_deref());
        if let Some(glob) = &query.glob {
            sql.add("file_path GLOB ?", glob);
        }
        sql
    }

    /// The matches in the order of their places.
    pub fn answer(&self, db: &Connection) -> rusqlite::Result<Answer> {
        let mut matches = self.sql().read(db)?;
        let name = match self {
            Self::Name { name, .. } => Some(&**name),
            Self::Query(query) => query.exact_name(),
        };
        if let Some((holder, member)) =
            name.filter(|_| matches.is_empty()).and_then(split_member_name)
        {
            let mut sql = Sql { conditions: Vec::new(), values: Vec::new() };
            sql.add("name = ?", member);
            sql.add("parent_name = ?", holder);
            if let Self::Name { kind, in_path, .. } = self {
                sql.filter(kind.as_deref(), in_path.as_deref());
            }
            matches = sql.read(db)?;
        }
        let note = match self {
            Self::Name { name, .. } if matches.is_empty() => why_no_member(db, name)?,
            _ => None,
        };
        Ok(Answer { note, disambiguation: Disambiguation::of(&matches), matches })
    }
}

impl Sql {
    fn add(&mut self, condition: &'static str, value: &str) {
        self.conditions.push(condition);
        self.values.push(value.to_owned());
    }

    fn filter(&mut self, kind: Option<&str>, path: Option<&str>) {
        if let Some(kind) = kind {
            self.add("kind = ?", kind);
        }
        match path {
            // The project itself.
            None | Some("") => {}
            Some(path) if is_folder(path) => {
                let folder = path.strip_suffix('/').unwrap_or(path);
                let below = format!("{}%", escaped(&format!("{folder}/")));
                self.add(r"file_path LIKE ? ESCAPE '\'", &below);
            }
            Some(path) => self.add("file_path = ?", path),
        }
    }

    fn text(&self) -> String {
        format!(
            "SELECT {COLUMNS}
               FROM symbols
               WHERE {}
               ORDER BY file_path ASC, line_start ASC",
            self.conditions.join(" AND ")
        )
    }

    fn read(&self, db: &Connection) -> rusqlite::Result<Vec<Match>> {
        let values = self.values.iter().map(|value| Value::Text(value.clone()));
        let mut statement = db.prepare_cached(&self.text())?;
        let rows = statement.query_map(params_from_iter(values), |row| {
            Ok(Match {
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
                source: None,
            })
        })?;
        let mut matches: Vec<Match> = rows.collect::<rusqlite::Result<_>>()?;
        // On the same line, SQLite may return them in any order.
        matches.sort_by(|a, b| a.place().cmp(&b.place()));
        Ok(matches)
    }
}

/// The path counts from `root`, and a `/` at its end still says that it's a folder.
fn below(root: &Path, path: &str) -> String {
    let below = paths::in_project(root, path);
    if path.ends_with(std::path::is_separator) && !below.is_empty() { below + "/" } else { below }
}

/// `%` and `_` as they are, in a pattern of `LIKE`.
fn escaped(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '\\' | '_' | '%') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

/// A path without a dot in its last part counts as a folder.
fn is_folder(path: &str) -> bool {
    path.ends_with('/') || !path.rsplit('/').next().unwrap_or(path).contains('.')
}

impl Disambiguation {
    fn of(matches: &[Match]) -> Option<Self> {
        if matches.len() < 2 {
            return None;
        }
        let mut by_kind = IndexMap::new();
        for one in matches {
            *by_kind.entry(one.kind.clone()).or_default() += 1;
        }
        let mut files: Vec<_> = matches.iter().map(|one| one.file_path.clone()).collect();
        files.sort_unstable_by(|a, b| js::compare(a, b));
        files.dedup();
        Some(Self {
            n: matches.len(),
            by_kind,
            files,
            hint: "Multiple matches. Narrow with --kind <kind>, --in <path>, or --query 'kind:… name:… path:…'.",
        })
    }
}

/// Reads the code of symbols, and each file only once.
#[derive(Debug)]
pub struct Sources<'a> {
    db: &'a Connection,
    root: &'a Path,
    files: FxHashMap<String, Option<Rc<SourceFile>>>,
}

#[derive(Debug)]
struct SourceFile {
    text: String,
    is_stale: bool,
}

impl<'a> Sources<'a> {
    pub fn new(db: &'a Connection, root: &'a Path) -> Self {
        Self { db, root, files: FxHashMap::default() }
    }

    /// The lines from `first` to `last`, which count from 1. If the file has
    /// changed, they can hold the code of another symbol by now. So the name has to
    /// be in its line, or there is no text.
    pub fn read(
        &mut self,
        path: &str,
        first: u32,
        last: u32,
        (name, line): (&str, u32),
    ) -> rusqlite::Result<Source> {
        let Some(file) = self.file(path)? else {
            return Ok(Source { text: None, stale: true, missing: true });
        };
        if file.is_stale && !has_name_in_line(&file.text, line.max(first), name) {
            return Ok(Source { text: None, stale: true, missing: false });
        }
        let count = (last + 1).saturating_sub(first) as usize;
        let lines = file.text.split('\n').skip((first as usize).saturating_sub(1)).take(count);
        let text = lines.collect::<Vec<_>>().join("\n");
        Ok(Source { text: Some(text), stale: file.is_stale, missing: false })
    }

    fn file(&mut self, path: &str) -> rusqlite::Result<Option<Rc<SourceFile>>> {
        if let Some(file) = self.files.get(path) {
            return Ok(file.clone());
        }
        let file = match files::read_text(self.root, path) {
            Some(text) => {
                let indexed: Option<String> = self
                    .db
                    .prepare_cached("SELECT content_hash FROM files WHERE path = ?")?
                    .query_row([path], |row| row.get(0))
                    .optional()?;
                let is_stale = indexed.is_some_and(|hash| hash != codemap_text::hash(&text));
                Some(Rc::new(SourceFile { text, is_stale }))
            }
            None => None,
        };
        self.files.insert(path.to_owned(), file.clone());
        Ok(file)
    }
}

impl Answer {
    pub fn add_sources(&mut self, db: &Connection, root: &Path) -> rusqlite::Result<()> {
        let mut sources = Sources::new(db, root);
        for one in &mut self.matches {
            one.source = Some(sources.read(
                &one.file_path,
                one.line_start,
                one.line_end,
                (&one.name, one.name_line),
            )?);
        }
        Ok(())
    }
}
