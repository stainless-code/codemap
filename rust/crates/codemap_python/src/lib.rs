//! Reads Python files: what they declare, call and import. See `README.md`.

mod asked_names;
mod assigned;
mod bound;
mod calls;
mod complexity;
mod copied;
mod depth;
mod docs;
mod effects;
mod fixtures;
mod imports;
mod layout;
mod names;
mod offers;
mod outline;
mod own_names;
mod parts;
mod search_path;
mod statements;
mod symbols;
mod tests;
mod uses;
mod walk;
mod written;

use codemap_db::rows::{Cell, Rows};
use codemap_facts::{Extracted, Facts, ParseError};
use codemap_text::{Lines, Tags};
use ruff_python_ast::PySourceType;
use ruff_python_ast::token::{Token, TokenKind};
use ruff_text_size::{Ranged, TextRange};

pub use imports::{Modules, NoModules};
pub use layout::{Layout, Statement, StatementKind, layout};
pub use offers::names_of_module;
pub use outline::outline;
pub use parts::{Parts, parts};
pub use statements::{ImportStatement, NamePlace, import_statements};
pub use uses::{
    Imported, MemberUse, NameUse, Places, When, is_keyword, is_name, places, places_with_variables,
};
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
        _ => codemap_text::runs_python(first_line),
    }
}

/// Reads a file, and adds the rows of all tables but `files` and `markers`.
///
/// `add_file` adds the one in `files`, which has to be the first, and says where its
/// path is. It gets whether importing the file does something by itself.
pub fn extract(
    source: &str,
    path: &str,
    rows: &mut Rows,
    add_file: &dyn Fn(&mut Rows, bool) -> Cell,
    wants_clone_tokens: bool,
    modules: &dyn Modules,
) -> Extracted {
    depth::with_stack(source, || read(source, path, rows, add_file, wants_clone_tokens, modules))
        .unwrap_or_else(|| {
            let message = "nested too deeply to parse".to_owned();
            let error = ParseError { line: 1, column: 0, message, line_end: None };
            let facts = Facts { errors: vec![error], ..Facts::default() };
            let place = add_file(rows, false);
            facts.add_to(rows, place);
            Extracted { failure: facts.failure(), clone_tokens: None, markers: Vec::new() }
        })
}

fn read(
    source: &str,
    path: &str,
    rows: &mut Rows,
    add_file: &dyn Fn(&mut Rows, bool) -> Cell,
    wants_clone_tokens: bool,
    modules: &dyn Modules,
) -> Extracted {
    let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
    let tokens: &[Token] = parsed.tokens();
    let lines = Lines::of(source);
    let mut walk = Walk::new(source, path, &lines, modules);
    walk.module(parsed.suite());
    walk.note_asked_names();
    let (mut facts, docstrings) = walk.finish();
    let errors = parsed.errors().iter().take(MOST_ERRORS).map(|error| {
        let at = lines.position(error.location.start().to_u32());
        let message = error.error.to_string();
        ParseError { line: at.line, column: at.column, message, line_end: None }
    });
    facts.errors = errors.collect();

    let place_of = |range: TextRange| range.start().to_u32()..range.end().to_u32();
    let comments = tokens.iter().filter(|token| token.kind() == TokenKind::Comment);
    let comments: Vec<_> = comments.map(|comment| place_of(comment.range())).collect();
    let texts: Vec<_> = docstrings.iter().copied().map(place_of).collect();
    facts.metrics.count_lines(source, &lines, &comments, &texts);
    let place = add_file(rows, facts.has_side_effects);
    facts.add_to(rows, place);

    let clone_tokens =
        wants_clone_tokens.then(|| copied::tokens(source, &lines, tokens, &docstrings));
    let mut noted = [comments, texts].concat();
    noted.sort_unstable_by_key(|place| place.start);
    let mut markers = codemap_facts::notes(source, &lines, &noted, Tags::Plain);
    for marker in &mut markers {
        // The end of a docstring on the same line.
        for quotes in ["\"\"\"", "'''"] {
            if let Some(text) = marker.content.strip_suffix(quotes) {
                marker.content = text.trim_ascii_end().to_owned();
            }
        }
    }
    Extracted { failure: facts.failure(), clone_tokens, markers }
}

/// Adds only the rows about its imports and its tests. `place` is the path of the file.
pub fn add_imports_and_tests(
    source: &str,
    path: &str,
    rows: &mut Rows,
    place: Cell,
    modules: &dyn Modules,
) {
    depth::with_stack(source, || {
        let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
        let lines = Lines::of(source);
        let mut walk = Walk::new(source, path, &lines, modules);
        walk.module(parsed.suite());
        walk.finish().0.add_imports_and_tests_to(rows, place);
    });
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
