//! The shortest way from one function to another.

use codemap_db::unfollowed::language_of;
use codemap_index::SymbolReader;
use codemap_project::Config;
use codemap_recipes::{Catalog, Resolved, Values};
use indexmap::{IndexMap, IndexSet};
use rusqlite::{Connection, params, params_from_iter};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::coverage::ResolutionCoverage;
use crate::place::Place;
use crate::snippets::{
    Snippet, SymbolMatch, find_symbols, read_code, snippet_budget, within_source_budget,
};
use crate::sql::{has_rows, json, rows};
use crate::walk::{
    Directions, WalkOptions, WalkedNode, find_unfollowed, find_walked_impact, not_defined,
    resolve_target,
};
use crate::{Problem, in_snapshot};

const DEFAULT_MAX_DEPTH: u32 = 10;

/// Finds the path. A project can have its own.
const CALL_PATH: &str = "call-path";

/// What a path goes through.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PathVia {
    #[default]
    Calls,
    /// Imports between files.
    Dependencies,
    /// Imports only if there is no path of calls.
    All,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct TraceQuestion<'a> {
    pub from: &'a str,
    pub to: &'a str,
    /// How many steps the path may have. The default is 10.
    pub max_depth: Option<u32>,
    pub via: Option<PathVia>,
    /// How much code to show. The default depends on the size of the project.
    pub budget_chars: Option<u32>,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "TraceAnswer")]
pub struct Trace {
    pub from: String,
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<PathVia>,
    /// Empty if there is none.
    pub path: Vec<Hop>,
    /// The functions on the way.
    pub snippets: Vec<Snippet>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncation: Option<TraceTruncation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippets_skipped_reason: Option<&'static str>,
    /// Many imports lead nowhere, so a path may be missing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// What was looked for, if there is no path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
pub struct TraceTruncation {
    pub snippets: bool,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "TraceHop")]
pub struct Hop {
    pub file_path: String,
    pub caller_name: String,
    pub callee_name: String,
    pub line_start: Option<u32>,
    #[serde(rename = "hop")]
    pub step: u32,
    /// `calls`, `creates` or `dependencies`
    pub via: String,
}

impl Hop {
    fn is_import(&self) -> bool {
        self.via == "dependencies"
    }
}

pub fn trace(
    db: &Connection,
    project: &Config,
    recipes: &Catalog,
    question: &TraceQuestion,
) -> Result<Trace, Problem> {
    in_snapshot(db, || answer(db, project, recipes, question))
}

fn answer(
    db: &Connection,
    project: &Config,
    recipes: &Catalog,
    question: &TraceQuestion,
) -> Result<Trace, Problem> {
    let TraceQuestion { max_depth, via, budget_chars, .. } = *question;
    refuse_unfollowed(db, &[question.from, question.to])?;
    let (from, to) = (name_of(db, question.from)?, name_of(db, question.to)?);
    let search = Search {
        from: &from,
        to: &to,
        max_depth: max_depth.unwrap_or(DEFAULT_MAX_DEPTH),
        via: via.unwrap_or_default(),
    };
    let path = search.find_path(db, recipes)?;
    let has_path = !path.is_empty();
    if !has_path {
        assert_known(db, project, &[&from, &to])?;
    }
    let budget = match budget_chars {
        Some(budget) => budget,
        None => snippet_budget(db)?,
    };
    let mut reader = SymbolReader::new(db, &project.root);
    let mut snippets = Vec::new();
    for symbol in definitions_on(db, &path)? {
        snippets.push(read_code(&mut reader, symbol)?);
    }
    let (snippets, truncated) = within_source_budget(snippets, budget);
    let snippets_skipped_reason = if !has_path || !snippets.is_empty() {
        None
    } else if path.iter().all(Hop::is_import) {
        Some(
            "Path uses file-level dependency hops; use query_recipe call-path rows with `show` and `source` per hop.",
        )
    } else {
        Some("No indexed symbol definitions matched hop names; path rows are still valid.")
    };
    let start: Option<String> = if has_path { None } else { file_of(db, question.from)? };
    let coverage = start.map(|file| ResolutionCoverage::read(db, &file)).transpose()?.flatten();
    Ok(Trace {
        via,
        snippets,
        truncated,
        truncation: truncated.then_some(TraceTruncation { snippets: true }),
        snippets_skipped_reason,
        warning: coverage.and_then(|coverage| coverage.graph_empty_warning()),
        note: if has_path { None } else { Some(search.no_path_note(db)?) },
        path,
        from: question.from.to_owned(),
        to: question.to.to_owned(),
    })
}

/// No way leads through a language whose calls lead nowhere yet, and "no path"
/// would be a claim.
fn file_of(db: &Connection, name: &str) -> rusqlite::Result<Option<String>> {
    let sql = "SELECT file_path FROM symbols WHERE name = ? ORDER BY file_path";
    Ok(rows(db, sql, [name], |row| row.get(0))?.into_iter().next())
}

fn refuse_unfollowed(db: &Connection, names: &[&str]) -> Result<(), Problem> {
    for name in names {
        let Some(target) = find_unfollowed(db, name, None)? else { continue };
        let file = &target.matched_in[0];
        let language = language_of(db, file)?.unwrap_or_default();
        return Err(Problem::Refused(format!(
            "trace can't look for a way: `{name}` is in {file}, and codemap doesn't follow the calls in {language} files yet. `impact` for `{name}` lists the calls next to it by their names."
        )));
    }
    Ok(())
}

/// `save` for `Store.save`, unless something else has that name: the search
/// goes by names alone.
fn name_of(db: &Connection, asked: &str) -> Result<String, Problem> {
    let target = resolve_target(db, asked)?;
    let Some(holder) = target.member_of else { return Ok(asked.to_owned()) };
    let name = target.name;
    let file = target.matched_in.first();
    let mut other = None;
    for SymbolMatch { file_path, line_start, kind, parent_name, .. } in
        find_symbols(db, &name, None, None)?
    {
        let is_same = parent_name.as_ref() == Some(&holder) && Some(&file_path) == file;
        if kind != "param" && !is_same && language_of(db, &file_path)?.is_none() {
            other = Some(Place { file_path, line_start });
            break;
        }
    }
    let Some(other) = other else { return Ok(name) };
    Err(Problem::Refused(format!(
        "trace can't pick `{asked}`: it finds functions by `{name}` alone, and {other} has another `{name}`. `impact` for `{asked}` lists its callers and what it calls."
    )))
}

fn assert_known(db: &Connection, project: &Config, names: &[&str]) -> Result<(), Problem> {
    let names: IndexSet<_> = names.iter().collect();
    let unknown: Vec<String> = rows(
        db,
        "SELECT wanted.value FROM json_each(?) wanted
         WHERE NOT EXISTS (SELECT 1 FROM symbols WHERE name = wanted.value)
           AND NOT EXISTS (SELECT 1 FROM calls WHERE caller_name = wanted.value)
           AND NOT EXISTS (SELECT 1 FROM calls WHERE callee_name = wanted.value)",
        [json(&names)],
        |row| row.get(0),
    )?;
    if unknown.is_empty() {
        return Ok(());
    }
    let unknown: Vec<_> = unknown.iter().map(String::as_str).collect();
    Err(not_defined(db, Some(project), &unknown)?)
}

struct Search<'a> {
    from: &'a str,
    to: &'a str,
    max_depth: u32,
    via: PathVia,
}

impl Search<'_> {
    fn find_path(&self, db: &Connection, recipes: &Catalog) -> Result<Vec<Hop>, Problem> {
        let via = match self.via {
            PathVia::Calls => "calls",
            PathVia::Dependencies => "dependencies",
            PathVia::All => "all",
        };
        let recipe = recipes
            .find(CALL_PATH)
            .ok_or_else(|| Problem::Refused(recipes.problem(CALL_PATH).unwrap_or_default()))?;
        let values = Values::from_iter([
            ("from".to_owned(), self.from.into()),
            ("to".to_owned(), self.to.into()),
            ("max_depth".to_owned(), self.max_depth.into()),
            ("via".to_owned(), via.into()),
        ]);
        let Resolved(values) = recipe.resolve(&values, None).map_err(Problem::Refused)?;
        let path = rows(db, &recipe.sql, params_from_iter(values), |row| {
            Ok(Hop {
                file_path: row.get("file_path")?,
                caller_name: row.get("caller_name")?,
                callee_name: row.get("callee_name")?,
                line_start: row.get("line_start")?,
                step: row.get("hop")?,
                via: row.get("via")?,
            })
        })?;
        Ok(path)
    }

    fn no_path_note(&self, db: &Connection) -> Result<String, Problem> {
        let Self { from, to, max_depth, via } = self;
        if *via != PathVia::Dependencies
            && let Some(note) = self.way_of_impact(db)?
        {
            return Ok(note);
        }
        let doubt = "It can't see every call or import, so this doesn't prove that there is none.";
        if from == to && *via != PathVia::Dependencies {
            return Ok(format!(
                "Codemap found no direct call of `{from}` to itself, and trace doesn't look for a longer way back. {doubt}"
            ));
        }
        let (edges, hint) = match via {
            PathVia::Calls => ("calls", " `via` `all` looks through file imports too."),
            PathVia::Dependencies => ("file imports", ""),
            PathVia::All => ("calls or file imports", ""),
        };
        Ok(format!(
            "Codemap found no path from `{from}` to `{to}` through {edges} with `max_depth` {max_depth}. {doubt}{hint}"
        ))
    }

    /// `impact` follows more than the path does. Says which way it finds.
    fn way_of_impact(&self, db: &Connection) -> Result<Option<String>, Problem> {
        let Self { from, to, max_depth, .. } = self;
        let options = WalkOptions {
            target: to,
            direction: Directions::Up,
            depth: Some(0),
            limit: Some(usize::MAX),
            ..WalkOptions::default()
        };
        let callers = find_walked_impact(db, &options)?.matches;
        let is_from = |row: &&WalkedNode| row.name.as_deref() == Some(*from) && !row.by_name;
        let found: Vec<_> = callers.iter().filter(is_from).collect();
        let nearest = found.iter().filter(|row| !row.via_base).map(|row| row.depth).min();
        Ok(match nearest {
            None if found.is_empty() => None,
            None => Some(format!(
                "`{from}` reaches `{to}` only through a call of an interface or a base class, which trace doesn't follow. impact for `{to}` with direction up does, and marks these callers with `via_base`."
            )),
            Some(nearest) if nearest > *max_depth => Some(format!(
                "`{from}` reaches `{to}` in {nearest} steps according to impact, more than `max_depth` {max_depth}. Try `max_depth` {nearest}."
            )),
            Some(_) if is_called_in_object(db, &callers)? => Some(format!(
                "`{from}` reaches `{to}` through a call of a function in an object, which trace doesn't follow. impact for `{to}` with direction up does."
            )),
            Some(_) => None,
        })
    }
}

fn is_called_in_object(db: &Connection, callers: &[WalkedNode]) -> rusqlite::Result<bool> {
    let called = callers.iter().filter_map(|row| row.calls.as_ref());
    let called: IndexSet<_> = called.flat_map(|calls| &calls.callee_ids).collect();
    has_rows(
        db,
        "SELECT 1 FROM json_each(?) called
         CROSS JOIN symbols s ON s.id = called.value AND s.object_path IS NOT NULL",
        [json(&called)],
    )
}

/// The definitions on both sides of a call.
#[derive(Clone, Copy, Default)]
struct Ends {
    caller: Option<i64>,
    callee: Option<i64>,
}

const ENDS: &str = "
  SELECT c.caller_symbol_id,
         CASE WHEN s.kind IN ('function', 'class', 'method', 'getter', 'setter', 'property')
           OR s.class_scope_id IS NOT NULL
           THEN s.id END
  FROM calls c
  LEFT JOIN symbols s ON s.id = c.callee_symbol_id
  WHERE c.file_path = ? AND c.line_start = ?
    AND c.caller_name = ? AND c.callee_name = ?
  ORDER BY c.id";

/// Several calls on one line can look the same, so the one that fits the hops
/// next to it counts.
fn ends_of_hops(db: &Connection, path: &[Hop]) -> rusqlite::Result<Vec<Ends>> {
    let mut hops = Vec::new();
    for Hop { file_path, line_start, caller_name, callee_name, .. } in path {
        let call = params![file_path, line_start, caller_name, callee_name];
        hops.push(rows(db, ENDS, call, |row| {
            Ok(Ends { caller: row.get(0)?, callee: row.get(1)? })
        })?);
    }
    let mut chosen: Vec<Ends> = Vec::new();
    for (index, options) in hops.iter().enumerate() {
        let reached = chosen.last().and_then(|before| before.callee);
        let next = hops.get(index + 1).map_or(&[][..], Vec::as_slice);
        let fits = |ends: &&Ends| reached.is_none() || ends.caller == reached;
        let leads_on = |ends: &&Ends| {
            ends.callee.is_some() && next.iter().any(|next| next.caller == ends.callee)
        };
        let ends = options
            .iter()
            .filter(fits)
            .find(leads_on)
            .or_else(|| options.iter().find(fits))
            .or_else(|| options.first());
        chosen.push(ends.copied().unwrap_or_default());
    }
    Ok(chosen)
}

/// The functions on the way, each once.
fn definitions_on(db: &Connection, path: &[Hop]) -> rusqlite::Result<Vec<SymbolMatch>> {
    let mut found: IndexMap<(String, String, u32), SymbolMatch> = IndexMap::new();
    for (index, (hop, ends)) in path.iter().zip(ends_of_hops(db, path)?).enumerate() {
        if hop.is_import() {
            continue;
        }
        // The next call stands in the file that defines what this one calls.
        let callee_file = &path.get(index + 1).unwrap_or(hop).file_path;
        for (id, name, file) in [
            (ends.caller, &hop.caller_name, &hop.file_path),
            (ends.callee, &hop.callee_name, callee_file),
        ] {
            let symbol = match symbol_by_id(db, id)? {
                Some(symbol) => Some(symbol),
                None => symbol_by_name(db, name, file)?,
            };
            if let Some(symbol) = symbol {
                let key = (symbol.name.clone(), symbol.file_path.clone(), symbol.line_start);
                found.entry(key).or_insert(symbol);
            }
        }
    }
    Ok(found.into_values().collect())
}

fn symbol_by_id(db: &Connection, id: Option<i64>) -> rusqlite::Result<Option<SymbolMatch>> {
    let place: Vec<(String, String, u32)> =
        rows(db, "SELECT name, file_path, line_start FROM symbols WHERE id = ?", [id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
    let Some((name, file, line)) = place.into_iter().next() else { return Ok(None) };
    let symbols = find_symbols(db, &name, None, Some(&file))?;
    Ok(symbols.into_iter().find(|symbol| symbol.line_start == line))
}

/// In the file if it has one, else the first in the project.
fn symbol_by_name(
    db: &Connection,
    name: &str,
    file: &str,
) -> rusqlite::Result<Option<SymbolMatch>> {
    let mut symbols = find_symbols(db, name, None, Some(file))?;
    if symbols.is_empty() {
        symbols = find_symbols(db, name, None, None)?;
    }
    Ok(symbols.into_iter().next())
}
