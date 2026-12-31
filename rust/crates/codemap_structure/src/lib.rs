//! Languages that are read by a table: which node of the tree is a function, a type,
//! a call and so on. See `README.md`.

mod annotations;
mod comments;
mod complexity;
mod grammar;
mod languages;
mod leaves;
mod links;
mod parse;
mod symbols;
mod values;
mod walk;

use codemap_db::rows::Rows;
use codemap_facts::{Declared, Extracted, Facts};
use codemap_text::{Lines, Tags};

pub use languages::Language;

use walk::Walk;

/// Reads a file, and adds the rows of all tables but `files` and `markers`.
pub fn extract(
    language: Language,
    source: &str,
    path: &str,
    rows: &mut Rows,
    wants_clone_tokens: bool,
) -> Extracted {
    let place = rows.text(path);
    let lines = Lines::of(source);
    let Some(tree) = parse::tree(language, source) else {
        let mut facts = Facts { errors: vec![parse::without_end()], ..Facts::default() };
        facts.metrics.count_lines(source, &lines, &[], &[]);
        facts.add_to(rows, place);
        return Extracted { failure: facts.failure(), clone_tokens: None, markers: Vec::new() };
    };
    let found = Walk::new(language.grammar(), source, &lines).file(&tree);
    let mut facts = found.facts;
    let noted: Vec<_> = found.comments.places().collect();
    facts.metrics.count_lines(source, &lines, &noted, &[]);
    facts.add_to(rows, place);
    let mut markers = codemap_facts::notes(source, &lines, &noted, Tags::WithName);
    for marker in &mut markers {
        if let Some(text) = marker.content.strip_suffix("*/") {
            marker.content = text.trim_ascii_end().to_owned();
        }
    }
    let clone_tokens = wants_clone_tokens.then(|| found.leaves.clone_tokens(source, &lines));
    Extracted { failure: facts.failure(), clone_tokens, markers }
}

/// First and last line of a part that can't be read.
pub type UnreadPart = (u32, u32);

/// What a text declares that the index doesn't hold, in the order of the index.
/// Nothing for one that the parser gave up.
pub fn outline(language: Language, source: &str) -> Option<(Vec<Declared>, Vec<UnreadPart>)> {
    let lines = Lines::of(source);
    let tree = parse::tree(language, source)?;
    let facts = Walk::new(language.grammar(), source, &lines).file(&tree).facts;
    let parts = facts.errors.iter().filter_map(|error| Some((error.line, error.line_end?)));
    Some((facts.declared(), parts.collect()))
}
