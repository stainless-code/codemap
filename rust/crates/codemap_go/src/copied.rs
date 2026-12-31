//! What is needed to find copied code: the tokens of a file, and a hash for each
//! function that is the same for two with the same structure.

use codemap_facts::TokenList;
use codemap_text::{CloneTokens, Lines, hash};
use gosyn::TokenSpan;
use gosyn::token::{LitKind, Operator, TokenKind};

use crate::parse::Places;

/// Two texts with the same start of a hash are as good as the same.
const KEPT: usize = 12;

/// Names, words and values count as code. Brackets and commas are in the list too,
/// but only as the marks between them, so that a token is worth about as much as
/// one of JavaScript.
pub(crate) fn tokens(source: &str, lines: &Lines, places: &Places) -> CloneTokens {
    let mut list = TokenList::default();
    for token in code_of(places.all()) {
        let start = places.byte(token.start);
        let text = &source[start as usize..places.byte(token.end) as usize];
        let text = match token.kind {
            TokenKind::Literal(LitKind::Ident) => format!("n:{text}"),
            // They may hold what nobody should find in the index.
            TokenKind::Literal(LitKind::String | LitKind::Char) => {
                format!("s:{}", &hash(text)[..KEPT])
            }
            TokenKind::Operator(Operator::BraceRight) => "/".to_owned(),
            TokenKind::Operator(
                Operator::ParenLeft
                | Operator::ParenRight
                | Operator::BarackLeft
                | Operator::BarackRight
                | Operator::BraceLeft
                | Operator::Comma
                | Operator::Dot
                | Operator::Colon
                | Operator::SemiColon,
            ) => format!("f:{text}"),
            // With something in front, because `/` alone ends a block. No comment is left.
            _ => format!("t:{text}"),
        };
        // Numbers and operators hold no quote and no backslash.
        list.add(&text, lines.line(start));
    }
    list.finish()
}

/// Whatever the names and the values are.
pub(crate) fn body_hash(body: &[TokenSpan]) -> String {
    let mut structure = String::new();
    for token in code_of(body) {
        structure.push_str(match token.kind {
            TokenKind::Comment => "",
            TokenKind::Literal(LitKind::Ident) => "name",
            TokenKind::Literal(LitKind::String) => "text",
            TokenKind::Literal(LitKind::Char) => "character",
            TokenKind::Literal(_) => "number",
            TokenKind::Keyword(word) => word.into(),
            TokenKind::Operator(operator) => operator.into(),
        });
        structure.push(' ');
    }
    hash(&structure)
}

/// Without comments, and without the comma in front of a `)` on a line of its own.
fn code_of(tokens: &[TokenSpan]) -> impl Iterator<Item = &TokenSpan> {
    let code = || tokens.iter().filter(|token| token.kind != TokenKind::Comment);
    let next = code().skip(1).map(Some).chain([None]);
    code().zip(next).filter_map(|(token, next)| {
        let is_last = token.kind == TokenKind::Operator(Operator::Comma)
            && next.is_some_and(|next| {
                matches!(
                    next.kind,
                    TokenKind::Operator(
                        Operator::ParenRight | Operator::BraceRight | Operator::BarackRight
                    )
                )
            });
        (!is_last).then_some(token)
    })
}
