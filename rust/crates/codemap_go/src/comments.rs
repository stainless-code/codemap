//! What stands above a declaration, or behind it.

use std::ops::Range;

use codemap_text::Lines;
use gosyn::token::TokenKind;

use crate::parse::Places;

pub(crate) struct Comments<'a> {
    source: &'a str,
    /// In the order of the text.
    all: Vec<Comment>,
}

struct Comment {
    place: Range<u32>,
    first_line: u32,
    last_line: u32,
    /// No code in front of it on its line.
    is_alone: bool,
}

impl<'a> Comments<'a> {
    pub(crate) fn of(source: &'a str, lines: &Lines, places: &Places) -> Self {
        let mut last_code_line = 0;
        let mut all = Vec::new();
        for token in places.all() {
            let place = places.byte(token.start)..places.byte(token.end);
            let (first_line, last_line) = (lines.line(place.start), lines.line(place.end - 1));
            if token.kind == TokenKind::Comment {
                let is_alone = last_code_line != first_line;
                all.push(Comment { place, first_line, last_line, is_alone });
            } else {
                last_code_line = last_line;
            }
        }
        Self { source, all }
    }

    /// The comments that speak to a tool: `embed` for `//go:embed`, with what stands
    /// behind it, and the byte where the comment starts.
    pub(crate) fn directives(&self, name: &str) -> impl Iterator<Item = (u32, &'a str)> {
        self.all.iter().filter_map(move |comment| {
            let text = &self.source[comment.place.start as usize..comment.place.end as usize];
            let rest = text.strip_prefix("//go:")?.strip_prefix(name)?;
            rest.starts_with([' ', '\t']).then_some((comment.place.start, rest))
        })
    }

    pub(crate) fn places(&self) -> Vec<Range<u32>> {
        self.all.iter().map(|comment| comment.place.clone()).collect()
    }

    /// The comments right above a line, as `go doc` shows them.
    pub(crate) fn above(&self, line: u32) -> Option<String> {
        let end = self.all.partition_point(|comment| comment.first_line < line);
        let mut first = end;
        let mut below = line;
        for comment in self.all[..end].iter().rev() {
            if !comment.is_alone || comment.last_line + 1 != below {
                break;
            }
            below = comment.first_line;
            first -= 1;
        }
        self.text(&self.all[first..end])
    }

    /// `Size int // in bytes`, for the line where the declaration ends.
    pub(crate) fn behind(&self, line: u32) -> Option<String> {
        let first = self.all.partition_point(|comment| comment.first_line < line);
        let behind = self.all[first..].iter().take_while(|comment| comment.first_line == line);
        let last = behind.last().filter(|comment| !comment.is_alone)?;
        self.text(std::slice::from_ref(last))
    }

    fn text(&self, comments: &[Comment]) -> Option<String> {
        let mut lines: Vec<&str> = Vec::new();
        for comment in comments {
            let text = &self.source[comment.place.start as usize..comment.place.end as usize];
            match text.strip_prefix("//") {
                Some(text) if is_directive(text) => {}
                Some(text) => lines.push(text.strip_prefix(' ').unwrap_or(text).trim_ascii_end()),
                None => {
                    let text = text.trim_start_matches("/*").trim_end_matches("*/");
                    lines.extend(text.split('\n').map(str::trim_ascii_end));
                }
            }
        }
        let text = lines.join("\n").trim_matches('\n').to_owned();
        (!text.trim_ascii().is_empty()).then_some(text)
    }
}

/// `//go:embed files`, `//nolint:errcheck` and `//export Name` speak to a tool.
fn is_directive(text: &str) -> bool {
    let is_word = |word: &str| {
        !word.is_empty() && word.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    };
    let names_tool = text.split_once(':').is_some_and(|(tool, rest)| {
        is_word(tool) && rest.starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
    });
    names_tool || ["line ", "extern ", "export "].iter().any(|word| text.starts_with(word))
}
