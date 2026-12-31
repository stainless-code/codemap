//! Strings in code that may be the end of a path, although nobody knows where it
//! starts: `resolve(appDir, "plugins/router")`.

use std::sync::LazyLock;

use memchr::memchr3_iter;
use regex::Regex;

use crate::Place;
use crate::names::{Names, name_of_stem};

/// How far before a name a call can start.
const LONGEST_CALL: usize = 240;

pub(crate) fn names(text: &str, named_in: &str, names: &Names) -> Vec<Place> {
    let mut joins = None;
    let mut places = Vec::new();
    for end in memchr3_iter(b'"', b'\'', b'`', text.as_bytes()) {
        let Some(at) = start_of_path(text, end, names) else { continue };
        let written = &text[at..end];
        if names.is_import(written, named_in) {
            continue;
        }
        let path = written.trim_start_matches(['.', '/']);
        let name = name_of_stem(path);
        // `"@theme/Page"` or `"./src/add"` for the `index` of a folder.
        if names.is_sought_folder(name) && path.contains('/') && !is_in_import(text, at) {
            let folder = written.trim_end_matches('/');
            // The first part of an alias has another name than its folder.
            let folder = match folder.split_once('/') {
                Some((alias, rest)) if alias.starts_with(['@', '~', '#']) => rest,
                _ => folder,
            };
            let index = format!("{folder}/index");
            let mut paths = names.files_named(&index, named_in);
            if paths.is_empty() {
                paths = names.files_that_may_be(&index, named_in, false);
            }
            if !paths.is_empty() {
                places.push(Place { at, paths, is_string: true });
            }
        }
        if !names.is_sought(name) {
            continue;
        }
        let is_joined = is_in_join(text, at);
        let mut in_all = is_joined;
        let may_mean_a_file = path.contains('/') || {
            let says_something = name.contains(['-', '.', '_']);
            in_all &= says_something || names.is_rare(name, None);
            in_all
                || is_joined && names.is_rare(name, Some(names.package_of(named_in)))
                || says_something && *joins.get_or_insert_with(|| joins_a_variable(text))
        };
        if may_mean_a_file {
            let paths = names.files_that_may_be(written, named_in, in_all);
            if !paths.is_empty() {
                places.push(Place { at, paths, is_string: true });
            }
        }
    }
    places
}

/// `"factory": "./src/add"` in a config, for `src/add/index.ts`.
pub(crate) fn indexes(text: &str, named_in: &str, names: &Names) -> Vec<Place> {
    let mut places = Vec::new();
    for end in memchr3_iter(b'"', b'\'', b'`', text.as_bytes()) {
        let Some(at) = start_of_path(text, end, names) else { continue };
        let written = text[at..end].trim_end_matches('/');
        let is_beside = written.starts_with("./") || written.starts_with("../");
        if is_beside && names.is_sought_folder(name_of_stem(written)) {
            let paths = names.files_named(&format!("{written}/index"), named_in);
            if !paths.is_empty() {
                places.push(Place { at, paths, is_string: true });
            }
        }
    }
    places
}

/// Of `"plugins/router"`, `"dev-only"`, or `/router` behind a variable, if somebody
/// looks for the name before the quote at `end`. Most strings end with another word.
fn start_of_path(text: &str, end: usize, names: &Names) -> Option<usize> {
    let bytes = &text.as_bytes()[..end];
    let is_in_name =
        |byte: &u8| byte.is_ascii_alphanumeric() || b"_@.()[]-".contains(byte) || !byte.is_ascii();
    let start_of = |is_inside: &dyn Fn(&u8) -> bool| {
        bytes.iter().rposition(|byte| !is_inside(byte)).map(|before| before + 1)
    };
    let name = start_of(&is_in_name)?;
    let is_sought = |name: &str| names.is_sought(name) || names.is_sought_folder(name);
    if name == end || !is_sought(&text[name..end]) {
        return None;
    }
    let start = start_of(&|byte| is_in_name(byte) || *byte == b'/')?;
    matches!(bytes[start - 1], b'"' | b'\'' | b'`' | b'}').then_some(start)
}

/// The index follows `from "./parts"`, and `"@app/parts"` there is mostly a package.
fn is_in_import(text: &str, at: usize) -> bool {
    static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"\b(?:from|import|require)\s*\(?\s*["'`]$"#).expect("a valid pattern")
    });
    let start = text.floor_char_boundary(at.saturating_sub("require ( `".len()));
    IMPORT.is_match(&text[start..at])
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
