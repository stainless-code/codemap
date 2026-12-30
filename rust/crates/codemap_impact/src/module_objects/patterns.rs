//! ``import(`./pages/${name}.ts`)``: which files the name may lead to.

use codemap_modules::paths::{folder_of, join};
use rusqlite::Connection;
use rustc_hash::FxHashMap;

use crate::aliases::without_code_ending;
use crate::place::Place;
use crate::sql::rows;

const PATTERNS: &str = include_str!("patterns.sql");

/// Which of `modules` such a load may give, and where it stands.
pub(crate) fn find_loads(
    db: &Connection,
    modules: &[&str],
) -> rusqlite::Result<Vec<(String, Place)>> {
    let patterns: Vec<(Place, String)> =
        rows(db, PATTERNS, [], |row| Ok((Place::read(row, 0)?, row.get(2)?)))?;
    if patterns.is_empty() {
        return Ok(Vec::new());
    }
    let mut of_stem: FxHashMap<&str, Vec<&str>> = FxHashMap::default();
    for module in modules {
        of_stem.entry(without_code_ending(module)).or_default().push(module);
    }
    let mut found = Vec::new();
    for (place, pattern) in patterns {
        let folder = folder_of(&place.file_path);
        let given: Vec<&str> = if let Some((start, end)) = split_at_variables(&pattern) {
            let (start, end) = (join(folder, start), without_code_ending(end));
            modules.iter().copied().filter(|module| is_between(module, &start, end)).collect()
        } else {
            let path = join(folder, &pattern);
            let index = format!("{path}/index");
            let stems = [without_code_ending(&path), without_code_ending(&index)];
            stems.iter().filter_map(|stem| of_stem.get(stem)).flatten().copied().collect()
        };
        found.extend(given.into_iter().map(|module| (module.to_owned(), place.clone())));
    }
    Ok(found)
}

/// What stands before the first variable and behind the last one.
fn split_at_variables(pattern: &str) -> Option<(&str, &str)> {
    let (start, rest) = pattern.split_once("${")?;
    let (_, end) = rest.rsplit_once('}')?;
    Some((start, end))
}

/// Whether `path` is `start`, a name and `end`. The name has no `/`.
fn is_between(path: &str, start: &str, end: &str) -> bool {
    // Most paths start differently, which is quick to see.
    let name = path
        .strip_prefix(start)
        .and_then(|rest| without_code_ending(rest).strip_suffix(end))
        .filter(|name| !name.is_empty() && !name.contains('/'));
    name.is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_variable_stands_for_one_name() {
        assert_eq!(split_at_variables("./a/${b}/${c}.ts"), Some(("./a/", ".ts")));
        assert_eq!(split_at_variables("./a"), None);
        assert!(is_between("a/b/c.ts", "a/", "/c"));
        assert!(is_between("a/pre-b.ts", "a/pre-", ""));
        for path in ["a/b/d/c.ts", "a/c.ts", "b/b/c.ts", "a/.ts"] {
            assert!(!is_between(path, "a/", "/c"), "{path}");
        }
    }
}
