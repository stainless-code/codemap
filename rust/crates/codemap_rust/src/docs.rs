//! Comments, and what they say about the code below them.

use std::ops::Range;

use ra_ap_syntax::ast::{self, AstToken};
use ra_ap_syntax::{NodeOrToken, SyntaxKind, SyntaxNode, SyntaxToken};

/// All comments of a file, in its order.
pub(crate) fn comments(root: &SyntaxNode) -> Vec<Range<u32>> {
    let tokens = root.descendants_with_tokens().filter_map(NodeOrToken::into_token);
    tokens
        .filter(|token| ast::AnyComment::can_cast(token.kind()))
        .map(|token| token.text_range().start().into()..token.text_range().end().into())
        .collect()
}

/// The text of `/// …` and `/** … */` in front of an item.
pub(crate) fn doc_of(item: &SyntaxNode) -> Option<String> {
    let mut doc = Vec::new();
    for part in item.children_with_tokens().take_while(|part| is_comment(part.kind())) {
        if let NodeOrToken::Node(comment) = part {
            let tokens = comment.children_with_tokens().filter_map(NodeOrToken::into_token);
            tokens.for_each(|token| add_lines(&token, &mut doc));
        }
    }
    let text = doc.join("\n");
    let text = text.trim_ascii();
    (!text.is_empty()).then(|| text.to_owned())
}

/// Whether it says nothing to the compiler: a comment, or the space between two words.
pub(crate) fn is_comment(kind: SyntaxKind) -> bool {
    kind.is_trivia() || kind == SyntaxKind::DOC_COMMENT || ast::AnyComment::can_cast(kind)
}

fn add_lines(comment: &SyntaxToken, doc: &mut Vec<String>) {
    let text = comment.text();
    if let Some(line) = text.strip_prefix("///").filter(|line| !line.starts_with('/')) {
        doc.push(line.strip_prefix(' ').unwrap_or(line).trim_ascii_end().to_owned());
    } else if let Some(block) = text.strip_prefix("/**").and_then(|text| text.strip_suffix("*/")) {
        doc.extend(block.split('\n').map(|line| {
            let line = line.trim_ascii();
            line.strip_prefix('*').map_or(line, str::trim_ascii_start).to_owned()
        }));
    }
}
