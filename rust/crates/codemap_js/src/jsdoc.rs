use std::cell::OnceCell;

use codemap_text::js;
use oxc::allocator::Allocator;
use oxc::ast::{Comment, CommentKind};

/// The `/** … */` comments of a file.
pub(crate) struct JsDocs<'a> {
    docs: Vec<JsDoc<'a>>,
}

struct JsDoc<'a> {
    end: u32,
    /// Between `/*` and `*/`.
    raw: &'a str,
    text: OnceCell<&'a str>,
}

impl<'a> JsDocs<'a> {
    pub(crate) fn of(comments: &[Comment], source: &'a str) -> Self {
        let docs = comments
            .iter()
            .filter(|comment| {
                matches!(comment.kind, CommentKind::SingleLineBlock | CommentKind::MultiLineBlock)
            })
            .filter_map(|comment| {
                let raw = comment.content_span().source_text(source);
                raw.starts_with('*').then(|| JsDoc {
                    end: comment.span.end,
                    raw,
                    text: OnceCell::new(),
                })
            })
            .collect();
        Self { docs }
    }

    /// The doc comment of what starts here. Only other comments and modifiers
    /// may stand between the two.
    pub(crate) fn before(&self, start: u32, source: &str, arena: &'a Allocator) -> Option<&'a str> {
        let after = self.docs.partition_point(|doc| doc.end <= start);
        let doc = &self.docs[after.checked_sub(1)?];
        let mut between = &source[doc.end as usize..start as usize];
        while !between.is_empty() {
            // Up to the end of the file: a comment may only look like one that ends.
            let rest = &source[start as usize - between.len()..];
            let skipped = skip_before_declaration(rest)?;
            between = between.get(skipped..).unwrap_or_default();
        }
        let text = doc.text.get_or_init(|| clean(doc.raw, arena));
        (!text.is_empty()).then_some(text)
    }
}

const MODIFIERS: [&str; 7] =
    ["export", "default", "public", "private", "protected", "readonly", "override"];

fn skip_before_declaration(text: &str) -> Option<usize> {
    let spaces = js::spaces(text);
    if spaces > 0 {
        return Some(spaces);
    }
    if text.starts_with("//") {
        return Some(text.find(['\n', '\r', '\u{2028}', '\u{2029}']).unwrap_or(text.len()));
    }
    if let Some(comment) = text.strip_prefix("/*") {
        return comment.find("*/").map(|end| end + 4);
    }
    if text.starts_with("...") {
        return Some(3);
    }
    MODIFIERS.iter().map(|word| word.len()).zip(MODIFIERS).find_map(|(length, word)| {
        let rest = text.strip_prefix(word)?;
        (!rest.bytes().next().is_some_and(js::is_word)).then_some(length)
    })
}

/// Without the stars at the start of the lines.
fn clean<'a>(raw: &'a str, arena: &'a Allocator) -> &'a str {
    let without_star = |line: &'a str| {
        let Some(text) = line[js::spaces(line)..].strip_prefix('*') else { return line };
        text.strip_prefix(js::is_space).unwrap_or(text)
    };
    if !raw.contains('\n') {
        return js::trim(without_star(raw));
    }
    let mut text = String::with_capacity(raw.len());
    for (at, line) in raw.split('\n').enumerate() {
        if at > 0 {
            text.push('\n');
        }
        text.push_str(without_star(line));
    }
    arena.alloc_str(js::trim(&text))
}

const VISIBILITIES: [&str; 5] = ["public", "private", "internal", "alpha", "beta"];

/// The first tag such as `@internal` at the start of a line.
pub(crate) fn visibility(doc: &str) -> Option<&'static str> {
    doc.match_indices('@').find_map(|(at, _)| {
        let before = &doc[..at];
        let indent = &before[js::trim_end(before).len()..];
        if indent.len() < before.len() && !indent.contains('\n') {
            return None;
        }
        VISIBILITIES.into_iter().find(|word| {
            doc[at + 1..]
                .strip_prefix(word)
                .is_some_and(|rest| !rest.bytes().next().is_some_and(js::is_word))
        })
    })
}
