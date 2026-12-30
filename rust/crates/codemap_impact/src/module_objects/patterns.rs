//! ``import(`./pages/${name}.ts`)``: which files the name may lead to.

use codemap_modules::paths::{folder_of, join};
use rusqlite::Connection;

use super::wanted::Wanted;
use crate::aliases::without_code_ending;
use crate::place::Place;
use crate::sql::rows;

const PATTERNS: &str = include_str!("patterns.sql");

/// The wanted modules that such a load may give, and where it stands.
pub(super) fn find_loads(
    db: &Connection,
    wanted: &Wanted,
) -> rusqlite::Result<Vec<(String, Place)>> {
    let patterns: Vec<(Place, String)> =
        rows(db, PATTERNS, [], |row| Ok((Place::read(row, 0)?, row.get(2)?)))?;
    let mut found = Vec::new();
    for (place, pattern) in patterns {
        let folder = folder_of(&place.file_path);
        let mut add = |fits: &dyn Fn(&str) -> bool| {
            let modules = wanted.modules().filter(|module| fits(module));
            found.extend(modules.map(|module| (module.to_owned(), place.clone())));
        };
        if let Some((start, end)) = split_at_variables(&pattern) {
            let (start, end) = (join(folder, start), without_code_ending(end));
            add(&|module| is_between(module, &start, end));
        } else {
            let path = join(folder, &pattern);
            let index = format!("{path}/index");
            for path in [path, index] {
                let stem = without_code_ending(&path);
                add(&|module| without_code_ending(module) == stem);
            }
        }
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
    let name = without_code_ending(path)
        .strip_prefix(start)
        .and_then(|rest| rest.strip_suffix(end))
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
