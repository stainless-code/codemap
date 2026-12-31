//! What is needed to find copied code: the tokens of a file, and a hash for each
//! function that is the same for two with the same structure.

use codemap_facts::TokenList;
use codemap_text::{CloneTokens, Lines, hash};
use ra_ap_syntax::{NodeOrToken, SyntaxKind, SyntaxNode, SyntaxToken};

use crate::docs::is_comment;

/// Two texts with the same start of a hash are as good as the same.
const KEPT: usize = 12;

/// Names, words and values count as code. Brackets and commas are in the list too,
/// but only as the marks between them, so that a token is worth about as much as
/// one of JavaScript.
pub(crate) fn tokens(source: &str, lines: &Lines, root: &SyntaxNode) -> CloneTokens {
    let mut list = TokenList::default();
    for token in code_of(root) {
        let range = token.text_range();
        let text = &source[range.start().into()..range.end().into()];
        let text = match token.kind() {
            SyntaxKind::IDENT => format!("n:{text}"),
            // They may hold what nobody should find in the index, and a quote.
            kind if kind.is_literal() || kind == SyntaxKind::CHAR => {
                format!("s:{}", &hash(text)[..KEPT])
            }
            SyntaxKind::R_CURLY => "/".to_owned(),
            SyntaxKind::L_PAREN
            | SyntaxKind::R_PAREN
            | SyntaxKind::L_BRACK
            | SyntaxKind::R_BRACK
            | SyntaxKind::L_CURLY
            | SyntaxKind::COMMA
            | SyntaxKind::DOT
            | SyntaxKind::COLON
            | SyntaxKind::COLON2
            | SyntaxKind::SEMICOLON => format!("f:{text}"),
            // With something in front, because `/` alone ends a block.
            kind if kind.is_punct() || kind.is_any_identifier() => format!("t:{text}"),
            // What the parser doesn't know can hold anything.
            _ => format!("t:{}", &hash(text)[..KEPT]),
        };
        list.add(&text, lines.line(range.start().into()));
    }
    list.finish()
}

/// Whatever the names and the values are.
pub(crate) fn body_hash(body: &SyntaxNode) -> String {
    let mut structure = String::new();
    for token in code_of(body) {
        match token.kind() {
            SyntaxKind::IDENT => structure.push_str("name"),
            SyntaxKind::LIFETIME_IDENT => structure.push_str("lifetime"),
            SyntaxKind::STRING | SyntaxKind::BYTE_STRING | SyntaxKind::C_STRING => {
                structure.push_str("text");
            }
            kind if kind.is_literal() => structure.push_str("value"),
            _ => structure.push_str(token.text()),
        }
        structure.push(' ');
    }
    hash(&structure)
}

/// Without comments, and without the comma in front of a bracket that closes.
fn code_of(node: &SyntaxNode) -> impl Iterator<Item = SyntaxToken> {
    let all = node.descendants_with_tokens().filter_map(NodeOrToken::into_token);
    let mut code = all.filter(|token| !is_comment(token.kind())).peekable();
    std::iter::from_fn(move || {
        let token = code.next()?;
        let closes = |next: &SyntaxToken| {
            matches!(next.kind(), SyntaxKind::R_PAREN | SyntaxKind::R_BRACK | SyntaxKind::R_CURLY)
        };
        if token.kind() == SyntaxKind::COMMA && code.peek().is_some_and(closes) {
            return code.next();
        }
        Some(token)
    })
}
