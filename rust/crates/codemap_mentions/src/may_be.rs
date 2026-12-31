//! Strings in code that may be the end of a path, although nobody knows where it
//! starts: `resolve(appDir, "plugins/router")`.

use std::sync::LazyLock;

use regex::Regex;

use crate::Place;
use crate::names::{Names, name_of_stem};

/// How far before a name a call can start.
const LONGEST_CALL: usize = 240;

pub(crate) fn names(text: &str, named_in: &str, names: &Names) -> Vec<Place> {
    /// `"plugins/router"`, `"dev-only"`, and `/router` behind a variable
    static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"["'`}]((?:\.{0,2}/)*(?:[\w@.()\[\]-]+/)*[\w@.()\[\]-]+)["'`]"#)
            .expect("a valid pattern")
    });
    let mut joins = None;
    let mut places = Vec::new();
    for found in QUOTED.captures_iter(text) {
        let end = found.get(1).expect("a part of each match");
        let path = end.as_str().trim_start_matches(['.', '/']);
        let name = name_of_stem(path);
        if !names.is_sought(name) || names.is_import(end.as_str(), named_in) {
            continue;
        }
        let is_joined = is_in_join(text, end.start());
        let mut in_all = is_joined;
        let may_mean_a_file = path.contains('/') || {
            let says_something = name.contains(['-', '.', '_']);
            in_all &= says_something || names.is_rare(name, None);
            in_all
                || is_joined && names.is_rare(name, Some(names.package_of(named_in)))
                || says_something && *joins.get_or_insert_with(|| joins_a_variable(text))
        };
        if may_mean_a_file {
            let paths = names.files_that_may_be(end.as_str(), named_in, in_all);
            if !paths.is_empty() {
                places.push(Place { at: end.start(), paths, is_string: true });
            }
        }
    }
    places
}

/// `resolve(appDir, isAsync ? "entry.async" : "entry")`
fn is_in_join(text: &str, at: usize) -> bool {
    static JOIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:join|resolve)\((?:[^();]|\([^();]*\))*$").expect("a valid pattern")
    });
    JOIN.is_match(&text[text.floor_char_boundary(at.saturating_sub(LONGEST_CALL))..at])
}

/// `resolve(appDir, "components", file)`
fn joins_a_variable(text: &str) -> bool {
    static JOIN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:join|resolve)\([^();]*,\s*(?:[\w$.\[\]]+\s*\)|`[^`]*\$)")
            .expect("a valid pattern")
    });
    JOIN.is_match(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_counts_where_a_path_is_put_together() {
        for text in [
            "resolve(appDir, 'x')",
            "join(folder(a), b ? 'y' : 'x')",
            "path.join(\n  root,\n  'x',\n)",
        ] {
            assert!(is_in_join(text, text.find("'x").unwrap()), "{text}");
        }
        for text in ["join(a); f('x')", "list.join(', ') + 'x'", "f('x')"] {
            assert!(!is_in_join(text, text.find("'x").unwrap()), "{text}");
        }
        assert!(joins_a_variable("resolve(nuxt.options.appDir, 'components', file)"));
        assert!(!joins_a_variable("resolve(root, 'components')"));
    }
}
