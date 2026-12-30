//! What is needed to find copied code: the tokens of a file, and a hash for each
//! function that is the same for two with the same structure.

use std::fmt::Write;

use codemap_text::{CloneTokens, Lines, count, hash};
use ruff_python_ast::token::{Token, TokenKind};
use ruff_python_ast::visitor::source_order::{SourceOrderVisitor, TraversalSignal};
use ruff_python_ast::{AnyNodeRef, BoolOp, CmpOp, Expr, Operator, Singleton, Stmt, UnaryOp};
use ruff_text_size::{Ranged, TextRange};

use crate::docs::docstring;

/// Two texts with the same start of a hash are as good as the same.
const KEPT: usize = 12;

/// Names, words and values count as code. Brackets, commas and the layout are in
/// the list too, but only as the marks between them, so that a token is worth
/// about as much as one of JavaScript.
pub(crate) fn tokens(
    source: &str,
    lines: &Lines,
    tokens: &[Token],
    docstrings: &[TextRange],
) -> CloneTokens {
    let (mut texts, mut places, mut found) = (String::from("["), String::from("["), 0);
    let mut docstrings = docstrings.iter().peekable();
    for token in tokens {
        let range = token.range();
        while docstrings.next_if(|docstring| docstring.end() <= range.start()).is_some() {}
        if docstrings.peek().is_some_and(|docstring| docstring.contains_range(range)) {
            continue;
        }
        let text = &source[range];
        let text = match token.kind() {
            TokenKind::Comment | TokenKind::NonLogicalNewline | TokenKind::EndOfFile => continue,
            TokenKind::Newline => "f:line".to_owned(),
            TokenKind::Indent => "f:block".to_owned(),
            TokenKind::Dedent => "/".to_owned(),
            TokenKind::Identifier => format!("n:{text}"),
            kind if is_text(kind) => format!("s:{}", &hash(text)[..KEPT]),
            _ if matches!(text, "(" | ")" | "[" | "]" | "{" | "}" | "," | "." | ":" | ";") => {
                format!("f:{text}")
            }
            // With something in front, because `/` alone ends a block.
            _ => format!("t:{text}"),
        };
        let before = if found == 0 { "" } else { "," };
        // Numbers and operators hold no quote and no backslash.
        write!(texts, "{before}\"{text}\"").expect("a string takes everything");
        write!(places, "{before}{}", lines.line(range.start().to_u32()))
            .expect("a string takes everything");
        found += 1;
    }
    texts.push(']');
    places.push(']');
    CloneTokens { count: count(found), tokens: texts, lines: places }
}

/// They may hold what nobody should find in the index, and anything else that
/// isn't code.
const fn is_text(kind: TokenKind) -> bool {
    matches!(
        kind,
        TokenKind::String
            | TokenKind::FStringMiddle
            | TokenKind::TStringMiddle
            | TokenKind::IpyEscapeCommand
            | TokenKind::Unknown
    )
}

/// Whatever the names, the values and the annotations are, and without the
/// docstring.
pub(crate) fn body_hash(body: &[Stmt]) -> Option<String> {
    let body = if docstring(body).is_some() { &body[1..] } else { body };
    if body.is_empty() {
        return None;
    }
    let mut structure = Structure(String::new());
    structure.visit_body(body);
    Some(hash(&structure.0))
}

struct Structure(String);

impl Structure {
    fn add(&mut self, text: &str) {
        self.0.push_str(text);
        self.0.push(' ');
    }
}

impl<'a> SourceOrderVisitor<'a> for Structure {
    fn enter_node(&mut self, node: AnyNodeRef<'a>) -> TraversalSignal {
        write!(self.0, "{:?}(", node.kind()).expect("a string takes everything");
        let more = match node {
            AnyNodeRef::StmtFunctionDef(function) if function.is_async => "async ",
            AnyNodeRef::StmtFor(statement) if statement.is_async => "async ",
            AnyNodeRef::StmtWith(statement) if statement.is_async => "async ",
            AnyNodeRef::Comprehension(comprehension) if comprehension.is_async => "async ",
            AnyNodeRef::StmtTry(statement) if statement.is_star => "star ",
            _ => "",
        };
        self.0.push_str(more);
        TraversalSignal::Traverse
    }

    fn leave_node(&mut self, _: AnyNodeRef<'a>) {
        self.0.push(')');
    }

    fn visit_annotation(&mut self, _: &'a Expr) {}

    fn visit_singleton(&mut self, singleton: &'a Singleton) {
        self.add(match singleton {
            Singleton::None => "none",
            Singleton::True | Singleton::False => "bool",
        });
    }

    fn visit_bool_op(&mut self, operator: &'a BoolOp) {
        self.add(operator.as_str());
    }

    fn visit_operator(&mut self, operator: &'a Operator) {
        self.add(operator.as_str());
    }

    fn visit_unary_op(&mut self, operator: &'a UnaryOp) {
        self.add(operator.as_str());
    }

    fn visit_cmp_op(&mut self, operator: &'a CmpOp) {
        self.add(operator.as_str());
    }
}
