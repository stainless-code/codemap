//! The words of a file, to find copied code: the tokens of a file, and a hash for each
//! function that is the same for two with the same structure.

use std::ops::Range;

use codemap_facts::TokenList;
use codemap_text::{CloneTokens, Lines, hash};

/// Two texts with the same start of a hash are as good as the same.
const KEPT: usize = 12;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Name,
    Text,
    Number,
    /// A keyword, an operator or a bracket.
    Sign,
}

struct Leaf {
    kind: Kind,
    start: u32,
    end: u32,
}

/// In the order of the text, without comments.
#[derive(Default)]
pub(crate) struct Leaves(Vec<Leaf>);

impl Leaves {
    pub(crate) fn add(&mut self, kind: Kind, place: Range<usize>) {
        let (start, end) = (codemap_text::count(place.start), codemap_text::count(place.end));
        if start < end {
            self.0.push(Leaf { kind, start, end });
        }
    }

    /// Names, words and values count as code. Brackets and commas are in the list too,
    /// but only as the marks between them, so that a token is worth about as much as
    /// one of JavaScript.
    pub(crate) fn clone_tokens(&self, source: &str, lines: &Lines) -> CloneTokens {
        let mut list = TokenList::default();
        for leaf in &self.0 {
            let text = &source[leaf.start as usize..leaf.end as usize];
            let token = match leaf.kind {
                Kind::Name => format!("n:{}", plain(text)),
                // They may hold what nobody should find in the index.
                Kind::Text => format!("s:{}", &hash(text)[..KEPT]),
                Kind::Number => format!("t:{}", plain(text)),
                Kind::Sign => match text {
                    "}" => "/".to_owned(),
                    "(" | ")" | "[" | "]" | "{" | "," | "." | ":" | ";" => format!("f:{text}"),
                    _ => format!("t:{}", plain(text)),
                },
            };
            list.add(&token, lines.line(leaf.start));
        }
        list.finish()
    }

    /// Whatever the names and the values are. Nothing for a body on one line, which
    /// is no copy.
    pub(crate) fn body_hash(
        &self,
        source: &str,
        lines: &Lines,
        body: Range<usize>,
    ) -> Option<String> {
        let first = self.0.partition_point(|leaf| (leaf.start as usize) < body.start);
        let end = self.0.partition_point(|leaf| (leaf.start as usize) < body.end);
        let leaves = &self.0[first..end];
        let [_, inner @ .., _] = leaves else { return None };
        if lines.line(inner.first()?.start) == lines.line(inner.last()?.end - 1) {
            return None;
        }
        let mut structure = String::new();
        for leaf in leaves {
            structure.push_str(match leaf.kind {
                Kind::Name => "name",
                Kind::Text => "text",
                Kind::Number => "number",
                Kind::Sign => &source[leaf.start as usize..leaf.end as usize],
            });
            structure.push(' ');
        }
        Some(hash(&structure))
    }
}

/// A part with a syntax error can hold anything.
fn plain(text: &str) -> String {
    if text.contains(|c: char| matches!(c, '"' | '\\') || c.is_control()) {
        return hash(text)[..KEPT].to_owned();
    }
    text.to_owned()
}
