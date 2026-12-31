//! From a text to a tree.

use std::ops::ControlFlow;

use codemap_facts::ParseError;
use tree_sitter::{ParseOptions, Parser, Tree};

use crate::languages::Language;

/// How often the parser may ask whether to go on, which it does after every 100 steps.
/// By steps and not by the clock, so the same file always gives the same rows. Of 25,000
/// files in seven languages, none needed more than one for each 38 bytes.
const BYTES_FOR_ONE_ASK: usize = 10;
const FEWEST_ASKS: usize = 2_000;

/// Nothing if the parser doesn't come to an end.
pub(crate) fn tree(language: Language, source: &str) -> Option<Tree> {
    let mut parser = Parser::new();
    parser.set_language(&language.grammar().tree).expect("the grammar is made for this version");
    let mut left = FEWEST_ASKS + source.len() / BYTES_FOR_ONE_ASK;
    let mut count = |_: &_| {
        if left == 0 {
            return ControlFlow::Break(());
        }
        left -= 1;
        ControlFlow::Continue(())
    };
    let bytes = source.as_bytes();
    let options = ParseOptions::new().progress_callback(&mut count);
    parser.parse_with_options(&mut |at, _| &bytes[at.min(bytes.len())..], None, Some(options))
}

pub(crate) fn without_end() -> ParseError {
    ParseError {
        line: 1,
        column: 0,
        message: "the parser gave this file up".to_owned(),
        line_end: None,
    }
}
