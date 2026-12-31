//! Symbols with their code, callers, callees and neighbouring files.

use std::cmp::Ordering;

use codemap_db::unfollowed::{FileCounts, language_of};
use codemap_index::SymbolReader;
use codemap_project::Config;
use codemap_search::show::where_written;
use codemap_text::cut_end;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashMap;
use schemars::JsonSchema;
use serde::Serialize;

use crate::member_name::why_no_member;
use crate::snippets::{
    Snippet, SymbolMatch, cut_to_json_length, find_symbols, json_length, read_code, snippet_budget,
    within_budget,
};
use crate::sql::{is_false, json, rows};
use crate::walk::{
    Direction, Directions, Edge, Kind, Target, Termination, Via, WalkOptions, WalkedNode,
    find_unfollowed, find_walked_impact, walk_by_name,
};
use crate::words::by_count;
use crate::{Problem, in_snapshot};

/// A hub has more neighbouring files than are worth a row each.
const MAX_FILES_PER_EDGE: usize = 20;
/// Enough to say how many there are. `impact` has the full list.
const MAX_WALKED: usize = 5_000;
const MAX_SIGNATURE_UNITS: u32 = 199;
/// Rows and snippets together, compared to snippets alone.
const ANSWER_TO_SNIPPETS: u32 = 3;

#[derive(Clone, Copy, Debug, Default)]
pub struct ExploreQuestion<'a> {
    /// `save` or `Store.save`
    pub names: &'a [String],
    /// Only the definitions in this file or folder.
    pub in_path: Option<&'a str>,
    /// How many calls to follow, without a limit for `0`. The default is 1.
    pub depth: Option<u32>,
    /// Only neighbours of this kind: `function`, `file` and so on.
    pub kind: Option<&'a str>,
    /// How long the answer may be. The default depends on the size of the project.
    pub budget_chars: Option<u32>,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "ExploreAnswer")]
pub struct Exploration {
    pub names: Vec<String>,
    pub rows: Vec<Neighbour>,
    pub snippets: Vec<Snippet>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncation: Option<Truncation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// A caller, a callee or a neighbouring file.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct Neighbour {
    /// Whose neighbour it is.
    pub symbol: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub edge: Edge,
    pub depth: u32,
    #[serde(skip_serializing_if = "is_false")]
    pub via_base: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub by_name: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub not_followed: bool,
    /// Without one, only the file of the call is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub file_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_start: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_end: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

/// Which lists don't show everything.
#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "ExploreTruncation")]
pub struct Truncation {
    #[serde(skip_serializing_if = "is_false")]
    pub rows: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub files: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub snippets: bool,
    pub message: String,
}

pub fn explore(
    db: &Connection,
    project: &Config,
    question: &ExploreQuestion,
) -> Result<Exploration, Problem> {
    in_snapshot(db, || answer(db, project, question))
}

/// What is around one symbol.
#[derive(Default)]
struct Neighbourhood {
    definitions: Vec<SymbolMatch>,
    is_defined: bool,
    calls: Vec<Neighbour>,
    files: Vec<Neighbour>,
    /// Also those beyond [`MAX_FILES_PER_EDGE`].
    file_count: usize,
    /// There are more calls than the walk gave.
    is_open: bool,
    warning: Option<String>,
}

fn answer(
    db: &Connection,
    project: &Config,
    question: &ExploreQuestion,
) -> Result<Exploration, Problem> {
    let names: IndexSet<&str> = question.names.iter().map(String::as_str).collect();
    let budget = match question.budget_chars {
        Some(budget) => budget,
        None => ANSWER_TO_SNIPPETS * snippet_budget(db)?,
    };
    let budget = f64::from(budget);
    let mut found = Vec::new();
    for name in &names {
        found.push(find_neighbourhood(db, name, question)?);
    }

    let calls = interleave(found.iter_mut().map(|each| std::mem::take(&mut each.calls)));
    let all_calls = calls.len();
    let total_files =
        found.iter().filter(|each| !each.files.is_empty()).map(|each| each.file_count).sum();
    let mut all = calls;
    all.extend(interleave(found.iter_mut().map(|each| std::mem::take(&mut each.files))));
    let (mut listed, listed_chars) = within_budget(all.into_iter().map(Ok), budget * 2.0 / 3.0)?;
    let shown_calls = listed.len().min(all_calls);
    let shown_files = listed.len() - shown_calls;

    let own = interleave(found.iter_mut().map(|each| std::mem::take(&mut each.definitions)));
    let missing: Vec<_> = names
        .iter()
        .zip(&found)
        .filter(|(_, each)| !each.is_defined)
        .map(|(name, _)| *name)
        .collect();
    let symbols = unique(interleave([own, definitions_of(db, &listed)?]));
    let total_snippets = symbols.len();
    let mut reader = SymbolReader::new(db, &project.root);
    let snippets = symbols.into_iter().map(|symbol| read_code(&mut reader, symbol));
    let snippets = take_snippets(snippets, budget - listed_chars)?;

    let mut warnings = Vec::new();
    if !missing.is_empty() {
        let place = question.in_path.unwrap_or("the index");
        let mut nowhere = Vec::new();
        for name in missing {
            let places = question.in_path.is_none().then(|| where_written(name, project, db, None));
            match places.flatten() {
                Some(places) => {
                    warnings.push(format!("No definition of \"{name}\" in {place}, but {places}"));
                }
                None => nowhere.push(format!("\"{name}\"")),
            }
        }
        if !nowhere.is_empty() {
            warnings.push(format!("No definition of {} in {place}.", nowhere.join(", ")));
        }
        for name in &names {
            warnings.extend(why_no_member(db, name)?);
        }
    }
    let of_walks: IndexSet<_> = found.iter().filter_map(|each| each.warning.clone()).collect();
    warnings.extend(of_walks);
    let truncation = describe_cuts(&Counts {
        calls: (shown_calls, all_calls),
        is_open: found.iter().any(|each| each.is_open),
        files: (shown_files, total_files),
        snippets: (
            snippets.iter().filter(|snippet| !snippet.source_truncated).count(),
            total_snippets,
        ),
    });
    let order: FxHashMap<_, _> =
        names.iter().enumerate().map(|(index, name)| (*name, index)).collect();
    listed.sort_by(|a, b| {
        order[&*a.symbol].cmp(&order[&*b.symbol]).then_with(|| compare_neighbours(a, b))
    });
    Ok(Exploration {
        names: names.iter().map(|name| (*name).to_owned()).collect(),
        rows: listed,
        snippets,
        truncated: truncation.is_some(),
        truncation,
        warning: (!warnings.is_empty()).then(|| warnings.join(" ")),
    })
}

/// Files at the end, certain and near rows first, callers before callees.
fn compare_neighbours(a: &Neighbour, b: &Neighbour) -> Ordering {
    let rank = |edge| match edge {
        Edge::CalledBy => 1,
        Edge::CalledViaBase => 2,
        Edge::CalledByName => 3,
        Edge::CreatedBy => 4,
        Edge::Calls => 5,
        Edge::Creates => 6,
        Edge::DependsOn => 7,
        Edge::DependedOnBy => 8,
        _ => 0,
    };
    let key = |row: &Neighbour| {
        let is_file = row.kind.as_deref() == Some("file");
        (is_file, row.by_name, row.via_base, row.depth, rank(row.edge))
    };
    key(a).cmp(&key(b))
}

/// One item of each list in turn, so that a cut hits all lists alike.
fn interleave<T>(lists: impl IntoIterator<Item = Vec<T>>) -> Vec<T> {
    let mut lists: Vec<_> = lists.into_iter().map(Vec::into_iter).collect();
    let mut all = Vec::new();
    loop {
        let before = all.len();
        all.extend(lists.iter_mut().filter_map(Iterator::next));
        if all.len() == before {
            return all;
        }
    }
}

const DEFINITIONS: &str = "
  SELECT s.id, s.kind, s.file_path, s.line_start, s.line_end, s.signature
  FROM json_each(?) wanted CROSS JOIN symbols s ON s.id = wanted.value";

fn find_neighbourhood(
    db: &Connection,
    symbol: &str,
    question: &ExploreQuestion,
) -> Result<Neighbourhood, Problem> {
    let in_path = question.in_path.filter(|path| !path.is_empty());
    let definitions = find_symbols(db, symbol, None, in_path)?;
    let is_defined = !definitions.is_empty();
    let files: Option<Vec<_>> =
        in_path.map(|_| definitions.iter().map(|found| found.file_path.clone()).collect());
    if files.as_ref().is_some_and(Vec::is_empty) {
        return Ok(Neighbourhood::default());
    }
    if let Some(target) = find_unfollowed(db, symbol, in_path)? {
        return around_unfollowed(db, symbol, &target, definitions, question.kind);
    }
    let (definitions, namesakes) = without_unfollowed(db, definitions)?;
    let options = WalkOptions {
        target: symbol,
        via: Via::Calls,
        depth: Some(question.depth.unwrap_or(1)),
        limit: Some(MAX_WALKED),
        files,
        ..WalkOptions::default()
    };
    let walk = find_walked_impact(db, &options)?;
    let ids: Vec<_> = walk.matches.iter().filter_map(|row| row.symbol_id).collect();
    let mut definition_of: FxHashMap<i64, Neighbour> = FxHashMap::default();
    for (id, definition) in rows(db, DEFINITIONS, [json(&ids)], |row| {
        let signature: String = row.get(5)?;
        let is_long = codemap_text::js::utf16_len(&signature) > MAX_SIGNATURE_UNITS + 1;
        let signature = if is_long { cut_end(&signature, MAX_SIGNATURE_UNITS) } else { signature };
        let definition = Neighbour {
            kind: row.get(1)?,
            line_start: row.get(3)?,
            line_end: row.get(4)?,
            signature: Some(signature),
            ..Neighbour::new(symbol, Edge::Calls, row.get(2)?)
        };
        Ok((row.get(0)?, definition))
    })? {
        definition_of.insert(id, definition);
    }
    let neighbour = |row: WalkedNode| {
        let definition = row.symbol_id.and_then(|id| definition_of.get(&id)).cloned();
        Neighbour {
            name: row.name,
            edge: row.edge,
            depth: row.depth,
            via_base: row.via_base,
            by_name: row.by_name,
            not_followed: row.not_followed,
            ..definition.unwrap_or_else(|| Neighbour::new(symbol, row.edge, row.file_path))
        }
    };
    let (up, down): (Vec<_>, Vec<_>) =
        walk.matches.into_iter().partition(|row| row.direction == Direction::Up);
    // A cut must not hide the callers behind the callees.
    let up = up.into_iter().map(&neighbour).collect();
    let mut calls = interleave([up, down.into_iter().map(&neighbour).collect()]);
    let around: &[String] =
        if walk.target.kind == Kind::Symbol { &walk.target.matched_in } else { &[] };
    let mut files = Vec::new();
    let mut file_count = 0;
    for edge in [Edge::DependsOn, Edge::DependedOnBy] {
        let of_edge = neighbouring_files(db, symbol, around, edge)?;
        file_count += of_edge.len();
        files.extend(of_edge.into_iter().take(MAX_FILES_PER_EDGE));
    }
    if let Some(kind) = question.kind {
        calls.retain(|row| row.kind.as_deref() == Some(kind));
        files.retain(|row| row.kind.as_deref() == Some(kind));
    }
    Ok(Neighbourhood {
        definitions,
        is_defined,
        calls,
        files,
        file_count,
        is_open: walk.terminated_by == Termination::Limit,
        warning: joined([walk.warning, namesakes]),
    })
}

/// The definitions in languages whose names are followed, and what to say about
/// the others.
fn without_unfollowed(
    db: &Connection,
    definitions: Vec<SymbolMatch>,
) -> rusqlite::Result<(Vec<SymbolMatch>, Option<String>)> {
    let paths = definitions.iter().map(|found| &*found.file_path);
    let paths: IndexSet<&str> = paths.collect();
    let Some(files) = FileCounts::unfollowed_among(db, paths)? else {
        return Ok((definitions, None));
    };
    let mut followed = Vec::new();
    let mut left_out = None;
    for found in definitions {
        if language_of(db, &found.file_path)?.is_none() {
            followed.push(found);
        } else {
            left_out.get_or_insert(found);
        }
    }
    let note = left_out.map(|SymbolMatch { name, file_path, .. }| {
        let define = by_count(files.files(), "defines", "define");
        format!("{files} {define} `{name}` too, left out here. `--in {file_path}` shows the first.")
    });
    Ok((followed, note))
}

fn joined(parts: [Option<String>; 2]) -> Option<String> {
    let parts: Vec<String> = parts.into_iter().flatten().collect();
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// Around something in a language at level 1: only what has the name.
fn around_unfollowed(
    db: &Connection,
    symbol: &str,
    target: &Target,
    definitions: Vec<SymbolMatch>,
    kind: Option<&str>,
) -> Result<Neighbourhood, Problem> {
    let language = language_of(db, &target.matched_in[0])?.unwrap_or_default();
    let nodes = walk_by_name(db, target, Directions::Both)?;
    let neighbour = |row: WalkedNode| Neighbour {
        name: row.name,
        line_start: row.line_start,
        by_name: true,
        ..Neighbour::new(symbol, row.edge, row.file_path)
    };
    let (up, down): (Vec<_>, Vec<_>) =
        nodes.into_iter().partition(|row| row.direction == Direction::Up);
    let mut calls = interleave([
        up.into_iter().map(neighbour).collect(),
        down.into_iter().map(neighbour).collect(),
    ]);
    // Of something that is only a name, nobody knows what kind it is.
    calls.retain(|row| kind.is_none() || row.kind.as_deref() == kind);
    Ok(Neighbourhood {
        definitions,
        is_defined: true,
        calls,
        warning: Some(format!(
            "Codemap doesn't follow imports and names in {language} files yet, so the callers and callees of `{symbol}` only fit by their name, and neighbouring files are missing."
        )),
        ..Neighbourhood::default()
    })
}

impl Neighbour {
    fn new(symbol: &str, edge: Edge, file_path: String) -> Self {
        Self {
            symbol: symbol.to_owned(),
            name: None,
            edge,
            depth: 1,
            via_base: false,
            by_name: false,
            not_followed: false,
            kind: None,
            file_path,
            line_start: None,
            line_end: None,
            signature: None,
        }
    }
}

fn neighbouring_files(
    db: &Connection,
    symbol: &str,
    files: &[String],
    edge: Edge,
) -> rusqlite::Result<Vec<Neighbour>> {
    let (own, other) =
        if edge == Edge::DependsOn { ("from_path", "to_path") } else { ("to_path", "from_path") };
    let sql = format!(
        "SELECT DISTINCT d.{other}
         FROM json_each(?) wanted CROSS JOIN dependencies d ON d.{own} = wanted.value
         ORDER BY 1"
    );
    rows(db, &sql, [json(files)], |row| {
        let file = Neighbour::new(symbol, edge, row.get(0)?);
        Ok(Neighbour { kind: Some("file".to_owned()), ..file })
    })
}

fn definitions_of(db: &Connection, rows: &[Neighbour]) -> rusqlite::Result<Vec<SymbolMatch>> {
    let mut found = Vec::new();
    for Neighbour { name, kind, file_path, line_start, .. } in rows {
        let (Some(name), Some(kind)) = (name, kind) else { continue };
        let symbols = find_symbols(db, name, Some(kind), Some(file_path))?;
        found.extend(symbols.into_iter().find(|symbol| Some(symbol.line_start) == *line_start));
    }
    Ok(found)
}

fn unique(symbols: Vec<SymbolMatch>) -> Vec<SymbolMatch> {
    let mut by_place: IndexMap<(String, String, u32), SymbolMatch> = IndexMap::new();
    for symbol in symbols {
        let key = (symbol.name.clone(), symbol.file_path.clone(), symbol.line_start);
        by_place.entry(key).or_insert(symbol);
    }
    by_place.into_values().collect()
}

/// The first one gets half of the room if it is too long for all of it.
fn take_snippets(
    mut snippets: impl Iterator<Item = rusqlite::Result<Snippet>>,
    room: f64,
) -> rusqlite::Result<Vec<Snippet>> {
    let Some(mut first) = snippets.next().transpose()? else { return Ok(Vec::new()) };
    if json_length(&first) >= room
        && let Some(source) = first.source.replace(String::new())
    {
        first.source_truncated = true;
        let cut = cut_to_json_length(&source, room / 2.0 - json_length(&first));
        if cut.is_empty() {
            return Ok(Vec::new());
        }
        first.source = Some(cut);
    }
    Ok(within_budget(std::iter::once(Ok(first)).chain(snippets), room)?.0)
}

/// How many are shown, and how many there are.
struct Counts {
    calls: (usize, usize),
    is_open: bool,
    files: (usize, usize),
    snippets: (usize, usize),
}

fn describe_cuts(counts: &Counts) -> Option<Truncation> {
    let mut parts = Vec::new();
    let mut is_cut = |(shown, total): (usize, usize), more: &str, what: &str| {
        let is_cut = shown < total;
        if is_cut {
            parts.push(format!("{shown} of {more}{total} {what}"));
        }
        is_cut
    };
    let more = if counts.is_open { "more than " } else { "" };
    let rows = is_cut(counts.calls, more, "callers and callees");
    let files = is_cut(counts.files, "", "neighbouring files");
    let snippets = is_cut(counts.snippets, "", "whole snippets");
    if parts.is_empty() {
        return None;
    }
    let message = format!(
        "This answer is cut: {}. Raise budget_chars for more. impact with the name lists all callers and callees, impact with a file path all neighbouring files.",
        parts.join(", ")
    );
    Some(Truncation { rows, files, snippets, message })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_take_turns() {
        assert_eq!(interleave([vec![1, 4], vec![], vec![2, 5, 6], vec![3]]), [1, 2, 3, 4, 5, 6]);
    }
}
