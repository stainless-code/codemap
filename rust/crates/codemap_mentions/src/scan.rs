//! Finds what looks like the name of a file in any text.

use std::sync::LazyLock;

use codemap_text::js;
use regex::Regex;

use crate::Place;
use crate::names::{Names, stem_of, without_punctuation};

const LONGEST_PATH: usize = 400;

/// What a name can be made of.
fn is_in_name(c: char) -> bool {
    !js::is_space(c) && !r#""'`/\<>{}(),;:=|&?#*!%^"#.contains(c)
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

pub(crate) fn names(text: &str, named_in: &str, names: &Names) -> Vec<Place> {
    let mut places = Vec::new();
    let mut at = 0;
    while let Some(next) = text[at..].find(['/', '"', '\'', '`', '.']) {
        let start = at + next;
        let first = text.as_bytes()[start];
        let Some(length) = length_of_name(&text[start..]) else {
            at = start + 1;
            continue;
        };
        let end = start + length;
        at = end;
        if first != b'.' && !names.is_sought(&text[start + 1..end]) {
            continue;
        }
        let paths = names.files_named(without_punctuation(path_before(text, end)), named_in);
        if !paths.is_empty() && !is_excluded(text, end) {
            places.push(Place { at: start, paths });
        }
    }
    places
}

/// Of `/name` at the end of a path, of `"some-name` before a quote, or of
/// `.ts`.
fn length_of_name(text: &str) -> Option<usize> {
    let rest = &text[1..];
    match text.as_bytes()[0] {
        b'/' => {
            let end = rest.find(|c| !is_in_name(c)).unwrap_or(rest.len());
            (end > 0 && !rest[end..].starts_with('/')).then_some(1 + end)
        }
        b'.' => {
            // A text has many dots, and few of them begin an ending.
            let length = match rest.as_bytes() {
                [b'j' | b't', b's', ..] | [b'p', b'y', ..] => 2,
                [b'c' | b'm', b'j' | b't', b's', ..] => 3,
                _ => return None,
            };
            let behind = &rest[length..];
            let is_end = |behind: &str| {
                let behind = behind.strip_prefix('.').unwrap_or(behind);
                !behind.starts_with(|c| is_word(c) || matches!(c, '/' | '-'))
            };
            let behind = behind.strip_prefix('x').filter(|behind| is_end(behind)).unwrap_or(behind);
            is_end(behind).then(|| text.len() - behind.len())
        }
        _ => {
            let end = rest.find(|c| !is_word(c) && !matches!(c, '-' | '.'))?;
            let name = &rest[..end];
            let is_quoted = rest[end..].starts_with(['"', '\'', '`']);
            (is_quoted && is_compound(name)).then_some(1 + end)
        }
    }
}

/// `some-name`, `some.name` or `some_name`
fn is_compound(name: &str) -> bool {
    let has_parts = !name.split(['-', '.']).any(str::is_empty);
    let has_line = name.len() > 2 && name[1..name.len() - 1].contains('_');
    has_parts && (name.contains(['-', '.']) || has_line)
}

/// `import(`./pages/${name}.ts`)`
pub(crate) fn names_with_variable(text: &str, named_in: &str, names: &Names) -> Vec<Place> {
    static VARIABLE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\$\{[^{}`]*\}([A-Za-z0-9_./-]*)`").expect("a valid pattern"));
    let mut places = Vec::new();
    if !text.contains("${") {
        return places;
    }
    for found in VARIABLE.captures_iter(text) {
        let at = found.get(0).expect("the whole match").start();
        let end = &found[1];
        let start = path_before(text, at);
        if start.find('/').is_none_or(|slash| slash == 0) {
            continue;
        }
        let has_folder =
            start.match_indices('/').any(|(slash, _)| start[..slash].ends_with(is_word));
        let is_relative = start.starts_with('.') && has_folder;
        if stem_of(end).len() == end.len() && !is_relative {
            continue;
        }
        let paths = names.files_between(start, end, named_in);
        if !paths.is_empty() && !is_excluded(text, at) {
            places.push(Place { at, paths });
        }
    }
    places
}

/// The path that ends at `end`.
fn path_before(text: &str, end: usize) -> &str {
    let is_in_path = |c| is_in_name(c) || matches!(c, '/' | '(' | ')');
    let path = &text[..end];
    let earliest = earliest(text, end);
    let start = path[earliest..]
        .char_indices()
        .rev()
        .take_while(|(_, c)| is_in_path(*c))
        .last()
        .map_or(end, |(at, _)| earliest + at);
    let path = &path[start..];
    // `(src/a.ts` starts behind the bracket, `(group)/a.ts` with it.
    let inner = path.trim_start_matches(['(', '[']);
    let first = inner.split('/').next().unwrap_or(inner);
    if first.contains([')', ']']) { path } else { inner }
}

fn earliest(text: &str, end: usize) -> usize {
    text.floor_char_boundary(end.saturating_sub(LONGEST_PATH))
}

/// `"!src/a.ts"` in a list says that the file is left out.
fn is_excluded(text: &str, end: usize) -> bool {
    let is_between = |c: char| js::is_space(c) || matches!(c, '"' | '\'' | '`');
    let before = &text[earliest(text, end)..end];
    let mark = before.rfind(|c| is_between(c) || c == '!');
    let has_mark = mark.is_some_and(|mark| {
        before[mark..].starts_with('!') && before[..mark].ends_with(['"', '\'', '`'])
    });
    let last = text.floor_char_boundary((end + LONGEST_PATH).min(text.len()));
    let behind = text[end..last].split(is_between).next().unwrap_or_default();
    has_mark && !behind.contains('!')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sees_names_and_nothing_else() {
        let name = |text: &'static str| length_of_name(text).map(|length| &text[..length]);
        for (text, expected) in [
            ("/a.ts\"", Some("/a.ts")),
            ("/a/b", None),
            ("'my-file'", Some("'my-file")),
            ("'my_file'", Some("'my_file")),
            ("'plain'", None),
            ("'a--b'", None),
            ("'my-file ", None),
            (".tsx,", Some(".tsx")),
            (".ts.map", None),
            (".ts. Then", Some(".ts")),
            (".tsxy", None),
            (".mjs", Some(".mjs")),
            (".py --all", Some(".py")),
            (".python", None),
        ] {
            assert_eq!(name(text), expected, "{text}");
        }
    }

    #[test]
    fn finds_where_a_path_starts() {
        for (text, path) in [
            ("run (src/a.ts", "src/a.ts"),
            ("at app/(group)/a.ts", "app/(group)/a.ts"),
            ("(group)/a.ts", "(group)/a.ts"),
            ("\"./[id]/a", "./[id]/a"),
        ] {
            assert_eq!(path_before(text, text.len()), path);
        }
        assert!(is_excluded("[\"!src/a.ts\"]", 11));
        assert!(!is_excluded("\"src/a.ts\"", 9));
    }
}
