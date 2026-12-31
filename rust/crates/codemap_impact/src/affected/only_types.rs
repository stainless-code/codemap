//! Tests that need a change only for its types. Nothing of those is left when the
//! tests run, so they can't fail because of it.

use codemap_modules::paths::name_of;
use codemap_modules::{Link, Modules};
use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::walk::edges_to;
use super::{AffectedTest, Reach};
use crate::Problem;

/// Vitest and `tsd` check the types in such a file: `a.test-d.ts`
const TESTS_OF_TYPES: [&str; 2] = ["test-d.", "spec-d."];

/// The links on the way to these files that bring only types.
pub(super) fn links_among(
    db: &Connection,
    modules: &Modules,
    reached: &IndexMap<String, u32>,
) -> rusqlite::Result<FxHashSet<Link>> {
    let files: Vec<String> = reached.keys().cloned().collect();
    let edges = edges_to(db, &files)?.into_iter();
    let links = edges
        .filter(|(importer, _)| has_imports_of_types(importer) && reached.contains_key(importer));
    modules.type_links(db, &links.collect())
}

/// In other languages, such as Go, every link counts.
fn has_imports_of_types(path: &str) -> bool {
    codemap_loads::is_code(path) || codemap_text::has_python_ending(path)
}

/// What is reached without such links, and the tests that are only reached with
/// them.
pub(super) fn split(
    all: Reach,
    find_links: impl FnOnce(&IndexMap<String, u32>) -> rusqlite::Result<FxHashSet<Link>>,
    mut reach: impl FnMut(&FxHashSet<Link>) -> Result<Reach, Problem>,
) -> Result<(Reach, Vec<AffectedTest>), Problem> {
    let links = find_links(&all.walk.reached)?;
    if links.is_empty() {
        return Ok((all, Vec::new()));
    }
    let mut found = reach(&links)?;
    let mut only_types = Vec::new();
    for test in all.tests.in_order() {
        if found.tests.0.contains_key(&test.test_path) {
            continue;
        }
        if TESTS_OF_TYPES.iter().any(|name| name_of(&test.test_path).contains(name)) {
            found.tests.add(test);
        } else {
            only_types.push(AffectedTest { only_types: true, ..test });
        }
    }
    Ok((found, only_types))
}
