//! Reads Rust files: what they declare, call and import. See `README.md`.

mod attributes;
mod body;
mod calls;
mod complexity;
mod copied;
mod depth;
mod docs;
mod items;
mod macros;
mod parse;
mod paths;
mod patterns;
mod uses;
mod walk;

use codemap_db::rows::{Cell, Rows};
use codemap_facts::{Declared, Extracted, Facts, ParseError};
use codemap_text::{Lines, Tags};
use parse::{Parsed, parse};
use walk::Walk;

/// In `files.language`.
pub const LANGUAGE: &str = "rust";

pub fn is_rust(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.').is_some_and(|(_, ending)| ending.eq_ignore_ascii_case("rs"))
}

/// Reads a file, and adds the rows of all tables but `files` and `markers`. `place` is
/// the path of the file.
pub fn extract(source: &str, rows: &mut Rows, place: Cell, wants_clone_tokens: bool) -> Extracted {
    let lines = Lines::of(source);
    let read = || {
        let parsed = parse(source);
        let root = &parsed.root;
        let mut facts = facts_of(source, &lines, &parsed);
        let comments = docs::comments(root);
        facts.metrics.count_lines(source, &lines, &comments, &[]);
        facts.add_to(rows, place);
        let mut markers = codemap_facts::notes(source, &lines, &comments, Tags::WithName);
        for marker in &mut markers {
            if let Some((text, _)) = marker.content.split_once("*/") {
                marker.content = text.trim_ascii_end().to_owned();
            }
        }
        let clone_tokens = wants_clone_tokens.then(|| copied::tokens(source, &lines, root));
        Extracted { failure: facts.failure(), clone_tokens, markers }
    };
    depth::with_stack(source, read).unwrap_or_else(|| {
        let message = "the code is nested too deeply".to_owned();
        let errors =
            vec![ParseError { line: 1, column: 0, message: message.clone(), line_end: None }];
        rows.table(codemap_db::rows::Table::ParseErrors, &errors, |row, error| {
            row.add(&[&place, &error.line, &error.column, &error.message]);
        });
        Extracted { failure: Some(message), clone_tokens: None, markers: Vec::new() }
    })
}

/// Adds only the rows about its imports and its tests.
pub fn add_imports_and_tests(source: &str, rows: &mut Rows, place: Cell) {
    let lines = Lines::of(source);
    depth::with_stack(source, || {
        facts_of(source, &lines, &parse(source)).add_imports_and_tests_to(rows, place);
    });
}

/// What a text declares that the index doesn't hold. Nothing for a file with a
/// syntax error. The order is the one of the index.
pub fn outline(source: &str) -> Option<Vec<Declared>> {
    let lines = Lines::of(source);
    depth::with_stack(source, || {
        let facts = facts_of(source, &lines, &parse(source));
        facts.errors.is_empty().then(|| facts.declared())
    })
    .flatten()
}

fn facts_of<'a>(source: &'a str, lines: &'a Lines, parsed: &Parsed) -> Facts<'a> {
    let mut facts = Walk::new(source, lines).file(&parsed.root);
    facts.errors = parsed.errors(lines);
    facts
}

#[cfg(test)]
mod language_tests {
    use super::is_rust;

    #[test]
    fn a_file_is_rust_by_its_ending() {
        for (path, expected) in
            [("a/b.rs", true), ("a/b.RS", true), ("a.rs/b", false), ("rs", false), ("a.rsx", false)]
        {
            assert_eq!(is_rust(path), expected, "{path}");
        }
    }
}
