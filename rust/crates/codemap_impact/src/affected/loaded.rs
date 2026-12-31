//! Files of Python that nobody has to import: pytest loads each `conftest.py`
//! above a test, and Python the `__init__.py` of each package on the way to a
//! module. A change in one, or in what it imports, concerns all of them.

use codemap_modules::Link;
use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::AffectedTest;
use super::walk::edges_to;
use crate::sql::rows;

/// Each file with the one that was loaded by itself on the way to it, if any.
type Reached = IndexMap<String, Option<String>>;

const TESTS_BELOW: &str = "
    SELECT path FROM files f
    WHERE language = 'python' AND path > ?1 AND path < ?2
      AND EXISTS (SELECT 1 FROM test_suites t WHERE t.file_path = f.path)
    ORDER BY path";

/// The modules of a package, and all that import one.
const USERS_OF_PACKAGE: &str = "
    WITH module(path) AS MATERIALIZED (
      SELECT path FROM files
      WHERE language = 'python' AND path > ?1 AND path < ?2
    )
    SELECT path FROM module
    UNION
    SELECT d.from_path FROM module m CROSS JOIN dependencies d ON d.to_path = m.path
    ORDER BY 1";

/// Tests that only such a file leads to. `is_known` are those that the imports
/// lead to.
pub(super) fn find_tests(
    db: &Connection,
    changed: &[String],
    without: &FxHashSet<Link>,
    max_depth: u32,
    is_known: &dyn Fn(&str) -> bool,
    is_test: &dyn Fn(&str) -> rusqlite::Result<bool>,
) -> rusqlite::Result<Vec<AffectedTest>> {
    if !db.prepare_cached("SELECT 1 FROM files WHERE language = 'python'")?.exists([])? {
        return Ok(Vec::new());
    }
    let mut seen: Reached = changed.iter().map(|path| (path.clone(), None)).collect();
    let mut frontier: Vec<String> = changed.to_vec();
    let mut tests = Vec::new();
    for impact_depth in 1..=max_depth {
        let mut next = Reached::new();
        let mut reach = |file: String, through: Option<&String>| {
            if !seen.contains_key(&file) {
                let known = next.entry(file).or_insert_with(|| through.cloned());
                // An import says more.
                if through.is_none() {
                    *known = None;
                }
            }
        };
        let mut edges = edges_to(db, &frontier)?;
        edges.retain(|edge| !without.contains(edge));
        edges.sort_unstable();
        for (importer, target) in edges {
            reach(importer, seen[&target].as_ref());
        }
        for file in &frontier {
            let (folder, name) = file.rfind('/').map_or(("", &**file), |at| file.split_at(at + 1));
            let sql = match name {
                "conftest.py" => TESTS_BELOW,
                "__init__.py" if !folder.is_empty() => USERS_OF_PACKAGE,
                _ => continue,
            };
            let through = seen[file].as_ref().unwrap_or(file);
            // `0` comes right after `/`.
            let end = match folder.strip_suffix('/') {
                Some(folder) => format!("{folder}0"),
                None => char::MAX.to_string(),
            };
            for loaded in rows(db, sql, [folder, &end], |row| row.get(0))? {
                reach(loaded, Some(through));
            }
        }
        frontier = next.keys().cloned().collect();
        for (file, through) in &next {
            if through.is_some() && !is_known(file) && is_test(file)? {
                tests.push(AffectedTest {
                    loaded_through: through.clone(),
                    ..AffectedTest::new(file.clone(), impact_depth)
                });
            }
        }
        seen.extend(next);
        if frontier.is_empty() {
            break;
        }
    }
    Ok(tests)
}
