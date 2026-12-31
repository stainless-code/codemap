//! From changed files to all that import them, also through a package as a
//! whole when nothing says which of its files an import leads to.

use codemap_modules::load_patterns::PatternLoads;
use codemap_modules::{Dependents, Link, PackageDependents};
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::has_test_name;
use crate::sql::{json, rows};

/// Importers of files that the index has no edge to.
pub type GoneImporters = IndexMap<String, IndexSet<String>>;

/// Importers that `dependencies` doesn't have.
#[derive(Clone, Copy)]
pub struct MoreImporters<'a> {
    pub gone: Option<&'a GoneImporters>,
    pub loads: &'a PatternLoads,
    /// Links that count as if they weren't there.
    pub without: Option<&'a FxHashSet<Link>>,
}

impl<'a> MoreImporters<'a> {
    fn of(self, file: &'a str) -> impl Iterator<Item = &'a str> {
        let gone = self.gone.and_then(|gone| gone.get(file)).into_iter().flatten();
        gone.map(String::as_str).chain(self.loads.importers_of(file))
    }

    /// Whether the edge from an importer to its file counts.
    fn takes(self, edge: &Link) -> bool {
        self.without.is_none_or(|without| !without.contains(edge))
    }
}

/// Go builds a package as a whole, and tests it with all tests in its folder. A test
/// concerns no code.
const EDGES: &str = "
    SELECT d.from_path, d.to_path FROM json_each(?1) wanted
    CROSS JOIN dependencies d ON d.to_path = wanted.value
    UNION ALL
    SELECT other.path, own.path FROM (
      SELECT f.path, rtrim(f.path, replace(f.path, '/', '')) AS folder,
        m.owner_symbol_name AS package
      FROM json_each(?1) wanted
      CROSS JOIN files f ON f.path = wanted.value AND f.language = 'go'
      CROSS JOIN scopes m ON m.file_path = f.path AND m.local_id = 0
    ) own
    CROSS JOIN files other ON other.language = 'go'
      AND other.path >= own.folder AND other.path < own.folder || char(1114111)
      AND instr(substr(other.path, length(own.folder) + 1), '/') = 0
    CROSS JOIN scopes m ON m.file_path = other.path AND m.local_id = 0
    WHERE other.path GLOB '*_test.go'
      OR own.path NOT GLOB '*_test.go' AND m.owner_symbol_name IS own.package";

/// From all that import these files to them.
pub(super) fn edges_to(db: &Connection, files: &[String]) -> rusqlite::Result<Vec<Link>> {
    rows(db, EDGES, [json(files)], |row| Ok((row.get(0)?, row.get(1)?)))
}

/// All files that import `changed`, with the number of steps to them.
pub fn importers_of(
    db: &Connection,
    changed: &[String],
    max_depth: u32,
    more: MoreImporters,
) -> rusqlite::Result<IndexMap<String, u32>> {
    let mut seen: IndexMap<String, u32> = changed.iter().map(|path| (path.clone(), 0)).collect();
    let mut frontier: Vec<String> = seen.keys().cloned().collect();
    let mut depth = 0;
    while depth < max_depth && !frontier.is_empty() {
        depth += 1;
        let edges = edges_to(db, &frontier)?.into_iter();
        let mut found: Vec<String> =
            edges.filter(|edge| more.takes(edge)).map(|(importer, _)| importer).collect();
        found.extend(frontier.iter().flat_map(|file| more.of(file)).map(str::to_owned));
        frontier.clear();
        for file in found {
            if !seen.contains_key(&file) {
                seen.insert(file.clone(), depth);
                frontier.push(file);
            }
        }
    }
    Ok(seen)
}

/// A file that [`walk_with_packages`] reached.
#[derive(Clone, Debug)]
pub struct ReachedFile {
    pub depth: u32,
    /// The import on the way that only names a package.
    pub unfollowed_import: Option<String>,
}

/// Like the walk along the imports, but a change also concerns those who import
/// its package without leading to its source. Ends after the step with a goal.
pub fn walk_with_packages(
    db: &Connection,
    packages: &PackageDependents,
    changed: &[String],
    max_depth: u32,
    more: MoreImporters,
    is_goal: impl Fn(&str) -> bool,
) -> rusqlite::Result<IndexMap<String, ReachedFile>> {
    let mut seen: IndexMap<String, ReachedFile> = IndexMap::new();
    let mut visited: FxHashSet<*const Dependents> = FxHashSet::default();
    let mut next: IndexMap<String, Option<String>> =
        changed.iter().map(|path| (path.clone(), None)).collect();
    let mut depth = 0;
    while !next.is_empty() {
        let frontier: Vec<String> = next.keys().cloned().collect();
        for (file, unfollowed_import) in std::mem::take(&mut next) {
            seen.insert(file, ReachedFile { depth, unfollowed_import });
        }
        if depth == max_depth || frontier.iter().any(|file| is_goal(file)) {
            break;
        }
        let mut reach = |file: &str, import: Option<&String>| {
            if seen.contains_key(file) {
                return;
            }
            let known = next.entry(file.to_owned()).or_insert_with(|| import.cloned());
            // Better none at all, else the first in the alphabet.
            let is_better = match (&*known, import) {
                (Some(known), Some(import)) => js::compare(import, known).is_lt(),
                (Some(_), None) => true,
                (None, _) => false,
            };
            if is_better {
                *known = import.cloned();
            }
        };
        let mut edges = edges_to(db, &frontier)?;
        edges.retain(|edge| more.takes(edge));
        let way_to = |file: &str| seen[file].unfollowed_import.as_ref();
        for (importer, target) in &edges {
            reach(importer, way_to(target));
        }
        for file in &frontier {
            for importer in more.of(file) {
                reach(importer, way_to(file));
            }
            if has_test_name(file) {
                continue;
            }
            for group in packages.of_file(file) {
                if visited.insert(std::rc::Rc::as_ptr(&group)) {
                    for (importer, reason) in &group.importers {
                        reach(importer, Some(reason));
                    }
                }
            }
        }
        depth += 1;
    }
    Ok(seen)
}
