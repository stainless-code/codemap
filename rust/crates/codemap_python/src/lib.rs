//! Reads Python files: what they declare, call and import. See `README.md`.

mod calls;
mod complexity;
mod copied;
mod depth;
mod docs;
mod facts;
mod imports;
mod outline;
mod rows;
mod symbols;
mod tests;
mod walk;

use codemap_db::rows::{Cell, Rows};
use codemap_text::{CloneTokens, Lines, Marker};
use ruff_python_ast::PySourceType;
use ruff_python_ast::token::{Token, TokenKind};
use ruff_text_size::{Ranged, TextRange};

use facts::{Facts, ParseError};
pub use outline::{Declared, outline};
use walk::Walk;

/// In `files.language`.
pub const LANGUAGE: &str = "python";

/// A file with other code or many mistakes would give one error per word.
const MOST_ERRORS: usize = 20;

/// Whether a file is one of Python: by its ending, or by the first line of a
/// script without one.
pub fn is_python(path: &str, first_line: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((stem, ending)) if !stem.is_empty() => {
            ending.eq_ignore_ascii_case("py") || ending.eq_ignore_ascii_case("pyi")
        }
        _ => runs_python(first_line),
    }
}

/// `#!/usr/bin/env python3`, `#!/usr/bin/python -u`
fn runs_python(first_line: &str) -> bool {
    let Some(command) = first_line.strip_prefix("#!") else { return false };
    let mut words = command.split_ascii_whitespace();
    let program = |word: &str| word.rsplit('/').next().unwrap_or(word).to_owned();
    let mut name = words.next().map_or_else(String::new, program);
    if name == "env" {
        name =
            words.find(|word| !word.starts_with('-') && !word.contains('=')).map_or(name, program);
    }
    let version = name.strip_prefix("python").or_else(|| name.strip_prefix("pypy"));
    version.is_some_and(|version| version.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.'))
}

/// What one file holds, apart from its rows.
#[derive(Debug)]
pub struct Extracted {
    /// The first syntax error.
    pub failure: Option<String>,
    /// If they were asked for.
    pub clone_tokens: Option<CloneTokens>,
    /// Notes such as `TODO:` in comments and docstrings, not in other strings.
    pub markers: Vec<Marker>,
}

/// Reads a file, and adds the rows of all tables but `files` and `markers`.
pub fn extract(source: &str, path: &str, rows: &mut Rows, wants_clone_tokens: bool) -> Extracted {
    let place = rows.text(path);
    depth::with_stack(source, || read(source, path, rows, place, wants_clone_tokens))
        .unwrap_or_else(|| {
            let message = "nested too deeply to parse".to_owned();
            let error = ParseError { line: 1, column: 0, message };
            let facts = Facts { errors: vec![error], ..Facts::default() };
            rows::add(rows, place, &facts);
            Extracted { failure: failure_of(&facts), clone_tokens: None, markers: Vec::new() }
        })
}

fn read(
    source: &str,
    path: &str,
    rows: &mut Rows,
    place: Cell,
    wants_clone_tokens: bool,
) -> Extracted {
    let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
    let tokens: &[Token] = parsed.tokens();
    let lines = Lines::of(source);
    let mut walk = Walk::new(source, path, &lines);
    walk.module(parsed.suite());
    let mut facts = walk.finish();
    let errors = parsed.errors().iter().take(MOST_ERRORS).map(|error| {
        let at = lines.position(error.location.start().to_u32());
        ParseError { line: at.line, column: at.column, message: error.error.to_string() }
    });
    facts.errors = errors.collect();

    let comments = tokens.iter().filter(|token| token.kind() == TokenKind::Comment);
    let mut comments: Vec<TextRange> = comments.map(Ranged::range).collect();
    facts.metrics.count_lines(source, &lines, &comments, &facts.docstrings);
    rows::add(rows, place, &facts);

    let clone_tokens =
        wants_clone_tokens.then(|| copied::tokens(source, &lines, tokens, &facts.docstrings));
    comments.extend_from_slice(&facts.docstrings);
    comments.sort_unstable_by_key(Ranged::start);
    let mut markers = codemap_text::markers(source);
    markers.retain_mut(|marker| {
        let at = lines.offset(source, marker.line_number, marker.column_start);
        let is_note = at.is_some_and(|at| is_in(&comments, at));
        // The end of a docstring on the same line.
        for quotes in ["\"\"\"", "'''"] {
            if let Some(text) = marker.content.strip_suffix(quotes) {
                marker.content = text.trim_ascii_end().to_owned();
            }
        }
        is_note
    });
    Extracted { failure: failure_of(&facts), clone_tokens, markers }
}

/// Adds only the rows about its tests. `place` is the path of the file.
pub fn add_tests(source: &str, path: &str, rows: &mut Rows, place: Cell) {
    depth::with_stack(source, || {
        let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
        let lines = Lines::of(source);
        let mut walk = Walk::new(source, path, &lines);
        walk.module(parsed.suite());
        rows::add_tests(rows, place, &walk.finish());
    });
}

fn failure_of(facts: &Facts) -> Option<String> {
    facts.errors.first().map(|error| format!("syntax error: {}", error.message))
}

/// `ranges` are in the order of the text, and none is in another one.
fn is_in(ranges: &[TextRange], at: u32) -> bool {
    let next = ranges.partition_point(|range| range.start().to_u32() <= at);
    next > 0 && at < ranges[next - 1].end().to_u32()
}

#[cfg(test)]
mod language_tests {
    use super::is_python;

    #[test]
    fn a_file_is_python_by_its_ending_or_its_first_line() {
        for (path, first_line, expected) in [
            ("a/b.py", "", true),
            ("a/b.PYI", "", true),
            ("bin/run", "#!/usr/bin/env python3", true),
            ("bin/run", "#!/usr/bin/env -S python3 -u", true),
            ("bin/run", "#!/usr/bin/python2.7", true),
            ("bin/run", "#!/usr/bin/env PYTHONPATH=. python", true),
            ("bin/run", "#!/bin/sh", false),
            ("bin/run", "#!/usr/bin/pythonista", false),
            ("bin/run", "print()", false),
            ("a.b/run", "#!/usr/bin/python", true),
            // The ending says something else.
            ("run.sh", "#!/usr/bin/env python3", false),
            (".hook", "#!/usr/bin/env python3", true),
        ] {
            assert_eq!(is_python(path, first_line), expected, "{path} {first_line}");
        }
    }
}
