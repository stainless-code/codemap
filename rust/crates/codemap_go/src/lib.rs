//! Reads Go files: what they declare, call and import. See `README.md`.

mod calls;
mod comments;
mod complexity;
mod copied;
mod declares;
mod depth;
mod embedded;
mod ends;
mod imports;
mod names;
mod parse;
mod parts;
mod scan;
mod symbols;
mod tests;
mod text;
pub mod types;
mod values;
mod walk;

use codemap_db::rows::{Cell, Rows};
use codemap_facts::{Declared, Extracted, Facts};
use codemap_text::{Lines, Tags};

use comments::Comments;
pub use imports::{NoPackages, Packages};
use parse::{Parsed, with_tree};
pub use parts::{Parts, parts};
use walk::Walk;

/// In `files.language`.
pub const LANGUAGE: &str = "go";

/// A file with many mistakes says enough with these.
const MOST_ERRORS: usize = 20;

pub fn is_go(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.rsplit_once('.').is_some_and(|(_, ending)| ending.eq_ignore_ascii_case("go"))
}

/// Reads a file, and adds the rows of all tables but `files` and `markers`.
///
/// `add_file` adds the one in `files`, which has to be the first, and says where its
/// path is. It gets whether loading the file does something by itself.
pub fn extract(
    source: &str,
    path: &str,
    rows: &mut Rows,
    add_file: &dyn Fn(&mut Rows, bool) -> Cell,
    wants_clone_tokens: bool,
    project: &dyn Packages,
) -> Extracted {
    let lines = Lines::of(source);
    let found = with_tree(source, &mut |parsed| {
        let comments = Comments::of(source, &lines, &parsed.places);
        let mut facts = facts_of(source, path, &lines, parsed, &comments, project);
        let noted = comments.places();
        facts.metrics.count_lines(source, &lines, &noted, &[]);
        let place = add_file(rows, declares::of(&parsed.file).runs);
        facts.add_to(rows, place);
        let mut markers = codemap_facts::notes(source, &lines, &noted, Tags::WithName);
        for marker in &mut markers {
            if let Some(text) = marker.content.strip_suffix("*/") {
                marker.content = text.trim_ascii_end().to_owned();
            }
        }
        let clone_tokens =
            wants_clone_tokens.then(|| copied::tokens(source, &lines, &parsed.places));
        Extracted { failure: facts.failure(), clone_tokens, markers }
    });
    found.unwrap_or_else(|errors| {
        let mut facts = Facts { errors, ..Facts::default() };
        facts.metrics.count_lines(source, &lines, &[], &[]);
        let place = add_file(rows, false);
        facts.add_to(rows, place);
        Extracted { failure: facts.failure(), clone_tokens: None, markers: Vec::new() }
    })
}

/// Adds only the rows about its imports and its tests. `place` is the path of the file.
pub fn add_imports_and_tests(
    source: &str,
    path: &str,
    rows: &mut Rows,
    place: Cell,
    project: &dyn Packages,
) {
    let lines = Lines::of(source);
    // A file that can't be read has none.
    let _ = with_tree(source, &mut |parsed| {
        let comments = Comments::of(source, &lines, &parsed.places);
        facts_of(source, path, &lines, parsed, &comments, project)
            .add_imports_and_tests_to(rows, place);
    });
}

/// What a text declares that the index doesn't hold. Nothing for a file with a
/// syntax error. The order is the one of the index.
pub fn outline(source: &str, path: &str) -> Option<Vec<Declared>> {
    let lines = Lines::of(source);
    let read = &mut |parsed: &Parsed| {
        let comments = Comments::of(source, &lines, &parsed.places);
        let facts = facts_of(source, path, &lines, parsed, &comments, &NoPackages);
        facts.errors.is_empty().then(|| facts.declared())
    };
    with_tree(source, read).ok().flatten()
}

/// What a file says to the others of its package, and to those that import it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Declares {
    pub package: String,
    /// At the top level, without methods. Each once, in their order.
    pub names: Vec<String>,
    /// It has an `init`, or calls something to fill a variable.
    pub runs: bool,
}

/// Reads only as much of a file as the others want to know. A file that can't be read
/// declares nothing.
pub fn declares(source: &str) -> Declares {
    with_tree(source, &mut |parsed| declares::of(&parsed.file)).unwrap_or_default()
}

fn facts_of<'a>(
    source: &'a str,
    path: &str,
    lines: &'a Lines,
    parsed: &'a Parsed,
    comments: &'a Comments<'a>,
    project: &'a dyn Packages,
) -> Facts<'a> {
    let mut facts =
        Walk::new(source, path, lines, &parsed.places, comments, project).file(&parsed.file);
    let mut errors = parsed.errors.clone();
    errors.append(&mut facts.errors);
    errors.truncate(MOST_ERRORS);
    facts.errors = errors;
    facts
}

#[cfg(test)]
mod language_tests {
    use super::is_go;

    #[test]
    fn a_file_is_go_by_its_ending() {
        for (path, expected) in [
            ("a/b.go", true),
            ("a/b_test.GO", true),
            ("a.go/b", false),
            ("go", false),
            ("go.mod", false),
            ("a.gotmpl", false),
        ] {
            assert_eq!(is_go(path), expected, "{path}");
        }
    }
}
