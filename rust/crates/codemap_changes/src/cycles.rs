//! Which import cycles are new, and which old ones got more files.

use std::fmt::Write;
use std::rc::Rc;
use std::sync::LazyLock;

use codemap_commits::{ChangedFile, moved_paths};
use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use rustc_hash::FxHashMap;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::sql::rows;

const NAMED_FILES: usize = 3;

/// A file in a cycle. All files of one have the same `cycle_id`, `path` leads
/// through some of them.
#[derive(Clone, Debug)]
pub(crate) struct CycleRow {
    pub(crate) cycle_id: i64,
    pub(crate) cycle_size: i64,
    pub(crate) kind: String,
    pub(crate) file_path: String,
    pub(crate) path: String,
}

impl CycleRow {
    /// Nothing for the row of another recipe.
    pub(crate) fn from_row(row: &Map<String, Value>) -> Option<Self> {
        let number = |column: &str| row.get(column)?.as_i64();
        let text = |column: &str| Some(row.get(column)?.as_str()?.to_owned());
        Some(Self {
            cycle_id: number("cycle_id")?,
            cycle_size: number("cycle_size")?,
            kind: text("kind")?,
            file_path: text("file_path")?,
            path: text("path")?,
        })
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct ImportCycle {
    pub kind: String,
    pub files: i64,
    pub path: String,
}

/// An import cycle of the base that got more files.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct GrownCycle {
    pub files_before: usize,
    pub files: usize,
    /// Files that were in no cycle at the base.
    pub joined: Vec<String>,
}

#[derive(Debug, Default)]
pub(crate) struct ComparedCycles {
    /// The places of the rows of new cycles.
    pub(crate) added: Vec<usize>,
    pub(crate) grown: Vec<GrownCycle>,
}

type Files = Rc<IndexSet<String>>;

pub(crate) fn compare_cycles<E>(
    before: &[CycleRow],
    now: &[CycleRow],
    read_moved: impl FnOnce() -> Result<FxHashMap<String, String>, E>,
) -> Result<ComparedCycles, E> {
    let current = connect(now, &FxHashMap::default());
    let mut old = connect(before, &FxHashMap::default());
    let is_gone = old.keys().any(|file| !current.contains_key(file));
    if is_gone && current.keys().any(|file| !old.contains_key(file)) {
        old = connect(before, &read_moved()?);
    }
    let mut listed: IndexMap<*const IndexSet<String>, (Files, Vec<usize>)> = IndexMap::new();
    for (at, row) in now.iter().enumerate() {
        let cycle = &current[&row.file_path];
        let known = listed.entry(Rc::as_ptr(cycle));
        known.or_insert_with(|| (Rc::clone(cycle), Vec::new())).1.push(at);
    }
    let mut compared = ComparedCycles::default();
    for (cycle, places) in listed.into_values() {
        let known: Vec<&Files> = cycle.iter().filter_map(|file| old.get(file)).collect();
        let first = known.first().copied();
        let is_one = known.iter().all(|other| first.is_some_and(|one| Rc::ptr_eq(one, other)));
        // One file in common can be chance.
        let Some(first) = first.filter(|_| is_one && known.len() >= 2) else {
            compared.added.extend(places);
            continue;
        };
        let mut joined: Vec<String> = places
            .iter()
            .map(|at| &now[*at].file_path)
            .filter(|file| !old.contains_key(*file))
            .cloned()
            .collect();
        joined.sort_unstable_by(|a, b| js::compare(a, b));
        if !joined.is_empty() {
            compared.grown.push(GrownCycle {
                files_before: first.len(),
                files: cycle.len(),
                joined,
            });
        }
    }
    compared.added.sort_unstable();
    Ok(compared)
}

/// The whole cycle of each file. Two that share a file are one.
fn connect(rows: &[CycleRow], moved: &FxHashMap<String, String>) -> IndexMap<String, Files> {
    static ARROW: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r" -(?:lazy-|type-)?> ").expect("a valid pattern"));
    let mut by_id: IndexMap<i64, IndexSet<String>> = IndexMap::new();
    for row in rows {
        let files = by_id.entry(row.cycle_id).or_default();
        for file in ARROW.split(&row.path) {
            files.insert(moved.get(file).map_or(file, String::as_str).to_owned());
        }
    }
    let mut cycle_of: IndexMap<String, Files> = IndexMap::new();
    for mut files in by_id.into_values() {
        let known: Vec<Files> =
            files.iter().filter_map(|file| cycle_of.get(file)).cloned().collect();
        files.extend(known.iter().flat_map(|cycle| cycle.iter().cloned()));
        let cycle = Rc::new(files);
        for file in cycle.iter() {
            cycle_of.insert(file.clone(), Rc::clone(&cycle));
        }
    }
    cycle_of
}

pub(crate) fn compare_import_cycles(
    before: &Connection,
    now: &Connection,
    files: &[ChangedFile],
) -> rusqlite::Result<(Vec<ImportCycle>, Vec<GrownCycle>)> {
    let read = |db: &Connection| {
        rows(
            db,
            "SELECT cycle_id, cycle_size, kind, file_path, path FROM module_cycles
             WHERE kind != 'type' ORDER BY file_path",
            [],
            |row| {
                Ok(CycleRow {
                    cycle_id: row.get(0)?,
                    cycle_size: row.get(1)?,
                    kind: row.get(2)?,
                    file_path: row.get(3)?,
                    path: row.get(4)?,
                })
            },
        )
    };
    let current = read(now)?;
    let read_moved = || -> rusqlite::Result<_> { Ok(moved_paths(files)) };
    let compared = compare_cycles(&read(before)?, &current, read_moved)?;
    let mut added: IndexMap<i64, ImportCycle> = IndexMap::new();
    for at in compared.added {
        let CycleRow { cycle_id, cycle_size, kind, path, .. } = &current[at];
        added.entry(*cycle_id).or_insert_with(|| ImportCycle {
            kind: kind.clone(),
            files: *cycle_size,
            path: path.clone(),
        });
    }
    Ok((added.into_values().collect(), compared.grown))
}

impl GrownCycle {
    /// `show` writes the name of a file.
    pub(crate) fn describe(&self, show: impl Fn(&str) -> String) -> String {
        let Self { files_before, files, joined } = self;
        let count = joined.len();
        let named: Vec<String> = joined.iter().take(NAMED_FILES).map(|file| show(file)).collect();
        let mut text = format!(
            "{count} file{} joined an old import cycle ({files_before} files before, {files} now): {}",
            if count == 1 { "" } else { "s" },
            named.join(", ")
        );
        if count > NAMED_FILES {
            write!(text, " +{}", count - NAMED_FILES).expect("a text takes everything");
        }
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One row for each file, and the last one only if `is_whole`.
    fn cycle(files: &[&str], is_whole: bool) -> Vec<CycleRow> {
        let path = files.iter().chain(&files[..1]).copied().collect::<Vec<_>>().join(" -> ");
        let listed = files.len() - usize::from(!is_whole);
        let rows = files[..listed].iter().map(|&file| CycleRow {
            cycle_id: 1,
            cycle_size: i64::try_from(files.len()).unwrap(),
            kind: "static".to_owned(),
            file_path: file.to_owned(),
            path: path.clone(),
        });
        rows.collect()
    }

    /// New cycles, files that joined one, and whether it asked for renamed files.
    fn compare(before: &[&str], now: &[CycleRow]) -> (usize, Vec<String>, bool) {
        let mut has_asked = false;
        let ComparedCycles { added, grown } = compare_cycles(&cycle(before, true), now, || {
            has_asked = true;
            Ok::<_, ()>(FxHashMap::from_iter([("b.ts".to_owned(), "c.ts".to_owned())]))
        })
        .unwrap();
        (added.len(), grown.into_iter().flat_map(|cycle| cycle.joined).collect(), has_asked)
    }

    /// Git is slow in a large repository.
    #[test]
    fn renamed_files_are_sought_only_if_one_is_gone_and_one_is_new() {
        let (two, three) = (["a.ts", "b.ts"], ["a.ts", "b.ts", "c.ts"]);
        assert_eq!(compare(&two, &cycle(&two, true)), (0, vec![], false));
        assert_eq!(compare(&three, &cycle(&two, true)), (0, vec![], false));
        assert_eq!(compare(&two, &cycle(&three, true)), (0, vec!["c.ts".to_owned()], false));
        assert_eq!(compare(&two, &cycle(&["a.ts", "c.ts"], true)), (0, vec![], true));
    }

    #[test]
    fn a_file_without_a_row_has_not_joined() {
        assert_eq!(
            compare(&["a.ts", "b.ts"], &cycle(&["a.ts", "b.ts", "c.ts"], false)),
            (0, vec![], false)
        );
    }
}
