//! Which function, class or test a place in a file is in.

use std::cmp::Ordering;
use std::path::Path;
use std::sync::LazyLock;

use codemap_db::rusqlite::{self, CachedStatement, Connection, OptionalExtension};
use codemap_db::{unfollowed, unread_parts};
use codemap_js::{Allocator, ScopeKind};
use codemap_text::js;
use regex::Regex;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
pub struct EnclosingSymbol {
    pub name: String,
    /// `Store.save` for a function in `save`.
    pub inside: Option<String>,
    pub kind: String,
    pub line_start: u32,
    pub line_end: u32,
    /// Only for a function that has no entry in the index.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indexed_as: Option<EntryAround>,
}

/// What the index knows instead of a function.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(untagged)]
pub enum EntryAround {
    /// `null`: nothing but the module.
    Module,
    Symbol(Box<EnclosingSymbol>),
}

/// Looks into the index, or into the file if it changed since.
#[derive(Debug)]
pub struct Enclosing<'db> {
    db: Option<&'db Connection>,
}

/// What is declared in one file.
#[derive(Debug, Default)]
pub struct Containers {
    /// By the line where they start, those around others first.
    all: Vec<Container>,
    /// Where the last one in each [`GROUP`] ends. Most groups end before a line,
    /// and a large file has thousands of them.
    last_lines: Vec<u32>,
    unread_parts: Vec<(u32, u32)>,
}

const GROUP: usize = 64;

#[derive(Debug)]
struct Container {
    name: String,
    kind: String,
    line_start: u32,
    line_end: u32,
    column: u32,
    role: Role,
    has_entry: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Role {
    Function,
    Test,
    Other,
}

struct Declared {
    name: String,
    kind: String,
    line_start: u32,
    line_end: u32,
}

struct Symbol {
    declared: Declared,
    column: u32,
    is_in_scope: bool,
    has_body: bool,
}

struct Declarations {
    symbols: Vec<Symbol>,
    tests: Vec<Declared>,
    functions: Vec<Declared>,
    /// First and last line of each one.
    unread_parts: Vec<(u32, u32)>,
}

/// The file has a syntax error, so its functions are unknown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Broken;

/// Whose functions are known.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Language {
    Script,
    /// These only if the index has files of them.
    Python,
    Go,
    Rust,
    More(codemap_structure::Language),
}

impl<'db> Enclosing<'db> {
    pub const fn new(db: Option<&'db Connection>) -> Self {
        Self { db }
    }

    fn language_of(&self, path: &str) -> rusqlite::Result<Option<Language>> {
        let ending = Path::new(path).extension().unwrap_or_default().to_ascii_lowercase();
        if ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].iter().any(|one| ending == *one) {
            return Ok(Some(Language::Script));
        }
        let name = self.db.map(|db| unfollowed::other_language(db, path)).transpose()?.flatten();
        Ok(match name {
            Some("Python") => Some(Language::Python),
            Some("Go") => Some(Language::Go),
            Some("Rust") => Some(Language::Rust),
            Some(_) => codemap_structure::Language::of(path).map(Language::More),
            None => None,
        })
    }

    pub fn has_functions(&self, path: &str) -> rusqlite::Result<bool> {
        Ok(self.language_of(path)?.is_some())
    }

    /// `text` is what the file holds now. Without an index it is parsed.
    pub fn read(&self, path: &str, text: &str) -> rusqlite::Result<Result<Containers, Broken>> {
        let Some(language) = self.language_of(path)? else {
            return Ok(Ok(Containers::default()));
        };
        let indexed = self.db.map(|db| from_index(db, path, text, language)).transpose()?.flatten();
        let declarations = indexed.unwrap_or_else(|| match language {
            Language::Script => from_text(path, text),
            Language::Python => codemap_python::outline(text, path).map(from_outline).ok_or(Broken),
            Language::Go => codemap_go::outline(text, path).map(from_outline).ok_or(Broken),
            Language::Rust => codemap_rust::outline(text).map(from_outline).ok_or(Broken),
            Language::More(language) => codemap_structure::outline(language, text)
                .map(|(symbols, unread_parts)| Declarations {
                    unread_parts,
                    ..from_outline(symbols)
                })
                .ok_or(Broken),
        });
        Ok(declarations.map(|declarations| Containers::new(declarations, text)))
    }
}

/// Nothing if the index holds another state of the file.
fn from_index(
    db: &Connection,
    path: &str,
    text: &str,
    language: Language,
) -> rusqlite::Result<Option<Result<Declarations, Broken>>> {
    // One state for all questions, also if somebody updates the index meanwhile.
    // A query has one already.
    let _snapshot = db.is_autocommit().then(|| db.unchecked_transaction()).transpose()?;
    let is_broken: Option<bool> = db
        .prepare_cached(
            "SELECT EXISTS (SELECT 1 FROM parse_errors WHERE file_path = path AND line_end IS NULL)
             FROM files WHERE path = ? AND content_hash = ?",
        )?
        .query_row([path, &codemap_text::hash(text)], |row| row.get(0))
        .optional()?;
    let Some(is_broken) = is_broken else { return Ok(None) };
    if is_broken {
        return Ok(Some(Err(Broken)));
    }
    let symbols = db
        .prepare_cached(
            "SELECT name, kind, line_start, line_end, name_column_start, scope_local_id,
                    body_line_count, name_line
             FROM symbols WHERE file_path = ? ORDER BY id",
        )?
        .query_map([path], |row| {
            let declared = declared(row)?;
            let column = row.get::<_, Option<u32>>(4)?.unwrap_or(0);
            let is_decorated = matches!(language, Language::Python | Language::More(_))
                && row.get::<_, Option<u32>>(7)? != Some(declared.line_start);
            Ok(Symbol {
                declared,
                column: if is_decorated { 0 } else { column },
                is_in_scope: row.get::<_, Option<u32>>(5)?.is_some_and(|scope| scope != 0),
                has_body: row.get::<_, Option<u32>>(6)?.is_some(),
            })
        })?
        .collect::<Result<_, _>>()?;
    if language != Language::Script {
        let unread_parts = match language {
            Language::More(_) => unread_parts::of_file(db, path)?,
            _ => Vec::new(),
        };
        let (tests, functions) = (Vec::new(), Vec::new());
        return Ok(Some(Ok(Declarations { symbols, tests, functions, unread_parts })));
    }
    let read = |mut query: CachedStatement<'_>| {
        query.query_map([path], declared)?.collect::<Result<Vec<_>, _>>()
    };
    let tests = read(db.prepare_cached(
        "SELECT name, kind, line_start, line_end FROM test_suites WHERE file_path = ? ORDER BY id",
    )?)?;
    let functions = if text.contains("function") {
        read(db.prepare_cached(
            "SELECT owner_symbol_name, kind, line_start, line_end FROM scopes
             WHERE file_path = ? AND kind = 'function' AND owner_symbol_name IS NOT NULL
             ORDER BY local_id",
        )?)?
    } else {
        Vec::new()
    };
    Ok(Some(Ok(Declarations { symbols, tests, functions, unread_parts: Vec::new() })))
}

fn declared(row: &rusqlite::Row<'_>) -> rusqlite::Result<Declared> {
    Ok(Declared {
        name: row.get(0)?,
        kind: row.get(1)?,
        line_start: row.get(2)?,
        line_end: row.get(3)?,
    })
}

fn from_text(path: &str, text: &str) -> Result<Declarations, Broken> {
    let arena = Allocator::new();
    let rows = codemap_js::extract(&arena, text, path);
    if !rows.parse_errors.is_empty() {
        return Err(Broken);
    }
    let declared = |name: &str, kind: &str, line_start, line_end| Declared {
        name: name.to_owned(),
        kind: kind.to_owned(),
        line_start,
        line_end,
    };
    Ok(Declarations {
        symbols: rows
            .symbols
            .iter()
            .map(|row| Symbol {
                declared: declared(row.name, row.kind.as_str(), row.line_start, row.line_end),
                column: row.name_column_start,
                is_in_scope: row.scope_local_id.is_some_and(|scope| scope != 0),
                has_body: row.body_line_count.is_some(),
            })
            .collect(),
        tests: rows
            .test_suites
            .iter()
            .map(|row| declared(row.name, row.kind.as_str(), row.line_start, row.line_end))
            .collect(),
        functions: rows
            .scopes
            .iter()
            .filter(|row| row.kind == ScopeKind::Function)
            .filter_map(|row| {
                let name = row.owner_symbol_name.filter(|name| !name.is_empty())?;
                Some(declared(name, "function", row.line_start, row.line_end))
            })
            .collect(),
        unread_parts: Vec::new(),
    })
}

/// Its tests are functions and classes with a name, so they are symbols too.
fn from_outline(symbols: Vec<codemap_facts::Declared>) -> Declarations {
    let symbols = symbols.into_iter().map(|found| Symbol {
        column: if found.name_line == found.line_start { found.name_column } else { 0 },
        is_in_scope: found.is_in_scope,
        has_body: found.has_body,
        declared: Declared {
            name: found.name,
            kind: found.kind.to_owned(),
            line_start: found.line_start,
            line_end: found.line_end,
        },
    });
    let (tests, functions, unread_parts) = Default::default();
    Declarations { symbols: symbols.collect(), tests, functions, unread_parts }
}

impl Containers {
    fn new(declarations: Declarations, text: &str) -> Self {
        let unindexed = without_entry(&declarations, text);
        let Declarations { symbols, tests, unread_parts, .. } = declarations;
        let container = |declared: Declared, column, role| {
            let Declared { name, kind, line_start, line_end } = declared;
            Container { name, kind, line_start, line_end, column, role, has_entry: true }
        };
        let mut all: Vec<_> =
            tests.into_iter().map(|test| container(test, 0, Role::Test)).collect();
        all.extend(symbols.into_iter().filter_map(|symbol| {
            let role = symbol.role()?;
            Some(container(symbol.declared, symbol.column, role))
        }));
        all.extend(unindexed);
        all.sort_by(|a, b| {
            let lines = a.line_start.cmp(&b.line_start).then(b.line_end.cmp(&a.line_end));
            lines.then(a.column.cmp(&b.column))
        });
        let last_line = |group: &[Container]| group.iter().map(|one| one.line_end).max();
        let last_lines = all.chunks(GROUP).filter_map(last_line).collect();
        Self { all, last_lines, unread_parts }
    }

    /// At least all that have this line.
    fn near(&self, line: u32) -> impl Iterator<Item = &Container> {
        let started = self.all.partition_point(|one| one.line_start <= line);
        let groups = self.all[..started].chunks(GROUP).zip(&self.last_lines);
        groups.filter(move |(_, last_line)| **last_line >= line).flat_map(|(group, _)| group)
    }

    /// Where a part starts that nobody can read, in the function around a line or right
    /// next to it. In a type, only the line itself counts.
    pub fn unread_part(&self, line: u32, around: Option<&EnclosingSymbol>) -> Option<u32> {
        let (first, last) = around
            .filter(|symbol| matches!(&*symbol.kind, "function" | "method"))
            .map_or((line, line), |symbol| (symbol.line_start, symbol.line_end));
        let mut parts = self.unread_parts.iter();
        parts.find(|(start, end)| *start <= last + 1 && *end + 1 >= first).map(|part| part.0)
    }

    /// `line` counts from 1, `column` in UTF-16 units.
    pub fn at(&self, line: u32, text: &str, column: u32) -> Option<EnclosingSymbol> {
        let around: Vec<_> =
            self.near(line).filter(|one| one.is_around(line, text, column)).collect();
        let innermost = innermost(&around)?;
        let mut symbol = describe(&innermost);
        if !innermost.0.has_entry {
            let indexed: Vec<_> = around.into_iter().filter(|one| one.has_entry).collect();
            let entry = self::innermost(&indexed);
            symbol.indexed_as = Some(entry.map_or(EntryAround::Module, |found| {
                EntryAround::Symbol(Box::new(describe(&found)))
            }));
        }
        Some(symbol)
    }
}

impl Symbol {
    /// Nothing for what is no place to be in, such as a variable of a function.
    fn role(&self) -> Option<Role> {
        if self.has_body {
            return Some(Role::Function);
        }
        let is_shown = match &*self.declared.kind {
            "class" | "enum" | "interface" | "namespace" | "record" | "type" => true,
            "const" | "let" | "var" => !self.is_in_scope,
            _ => false,
        };
        is_shown.then_some(Role::Other)
    }
}

const NOT_ON_THIS_LINE: u32 = u32::MAX;

/// Functions with a name that the index has no symbol for: `setTimeout(function later() {})`.
fn without_entry(declarations: &Declarations, text: &str) -> Vec<Container> {
    let Declarations { symbols, tests, functions, .. } = declarations;
    if functions.is_empty() {
        return Vec::new();
    }
    let callbacks: FxHashSet<_> =
        tests.iter().map(|test| (test.line_start, test.line_end)).collect();
    let known: FxHashSet<_> = symbols
        .iter()
        .map(|symbol| &symbol.declared)
        .filter(|declared| declared.kind == "function")
        .map(|declared| (declared.line_start, declared.line_end, &*declared.name))
        .collect();
    let mut lines = Vec::new();
    let mut found = Vec::new();
    for function in functions {
        let &Declared { ref name, line_start, line_end, .. } = function;
        if callbacks.contains(&(line_start, line_end))
            || known.contains(&(line_start, line_end, &**name))
        {
            continue;
        }
        if lines.is_empty() {
            lines = text.split('\n').collect();
        }
        let line = lines.get(line_start as usize - 1).copied().unwrap_or_default();
        found.push(Container {
            name: name.clone(),
            kind: "function".to_owned(),
            line_start,
            line_end,
            column: start_of_function(line, name).unwrap_or(NOT_ON_THIS_LINE),
            role: Role::Function,
            has_entry: false,
        });
    }
    found
}

/// The spaces of JavaScript, for a class in a regular expression.
macro_rules! spaces {
    () => {
        r"\t\n\x0B\x0C\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}"
    };
}

fn start_of_function(line: &str, name: &str) -> Option<u32> {
    static FUNCTION: LazyLock<Regex> = LazyLock::new(|| {
        let pattern = concat!(
            r"(?:(?-u:\b)async[",
            spaces!(),
            r"]+)?(?-u:\b)function(?-u:\b)[*",
            spaces!(),
            "]*([^(<",
            spaces!(),
            "]+)"
        );
        Regex::new(pattern).expect("a valid pattern")
    });
    FUNCTION
        .captures_iter(line)
        .find(|found| &found[1] == name)
        .and_then(|found| found.get(0))
        .map(|found| js::utf16_len(&line[..found.start()]))
}

impl Container {
    fn is_around(&self, line: u32, text: &str, column: u32) -> bool {
        match (self.line_start.cmp(&line), line.cmp(&self.line_end)) {
            (Ordering::Greater, _) | (_, Ordering::Greater) => false,
            (starts, ends) => {
                (starts == Ordering::Less || self.has_begun(text, column))
                    && (ends == Ordering::Less || !self.has_ended(text, column))
            }
        }
    }

    /// The words in front of its name belong to it.
    fn has_begun(&self, text: &str, column: u32) -> bool {
        static BEFORE_NAME: LazyLock<Regex> = LazyLock::new(|| {
            let pattern = concat!(
                "^[*#",
                spaces!(),
                "]*(?:(?:abstract|async|class|const|declare|def|default|enum|export|function|get|\
                 interface|let|namespace|override|private|protected|public|readonly|set|static|\
                 type|var)[*#",
                spaces!(),
                "]+)*$"
            );
            Regex::new(pattern).expect("a valid pattern")
        });
        column >= self.column || BEFORE_NAME.is_match(&text[..js::byte_at(text, self.column)])
    }

    /// Its end is only known by its line. Of a function that is passed on, the
    /// other arguments may follow there.
    fn has_ended(&self, text: &str, column: u32) -> bool {
        if self.has_entry {
            return false;
        }
        let from =
            if self.line_start == self.line_end { js::byte_at(text, self.column) } else { 0 };
        let brace = text[from..].find('}').map(|at| js::utf16_len(&text[..from + at]));
        brace.is_none_or(|brace| column > brace)
    }
}

/// The innermost one, and those around it.
type Innermost<'a> = (&'a Container, Vec<&'a Container>);

fn innermost<'a>(around: &[&'a Container]) -> Option<Innermost<'a>> {
    let is_on_one_line = |one: &Container| one.line_start == one.line_end;
    let last = around.iter().rposition(|one| is_on_one_line(one));
    // Of several on this line only the last one counts.
    let kept: Vec<_> = around
        .iter()
        .enumerate()
        .filter(|(index, one)| Some(*index) == last || !is_on_one_line(one))
        .map(|(_, one)| *one)
        .collect();
    let chosen = kept
        .iter()
        .rposition(|one| one.role != Role::Other)
        .or_else(|| kept.len().checked_sub(1))?;
    Some((kept[chosen], kept[..chosen].to_vec()))
}

fn describe((chosen, outer): &Innermost<'_>) -> EnclosingSymbol {
    let mut inside = String::new();
    let mut separator = "";
    for one in outer.iter().filter(|one| one.role != Role::Test) {
        inside.push_str(separator);
        inside.push_str(&one.name);
        separator = if one.role == Role::Function { " > " } else { "." };
    }
    EnclosingSymbol {
        name: chosen.name.clone(),
        inside: (!inside.is_empty()).then_some(inside),
        kind: chosen.kind.clone(),
        line_start: chosen.line_start,
        line_end: chosen.line_end,
        indexed_as: None,
    }
}
