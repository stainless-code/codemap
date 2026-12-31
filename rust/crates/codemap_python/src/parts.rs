//! Where the comments, bodies and names are in a text, for whoever compares two
//! versions of it.

use std::ops::Range;

use ruff_python_ast::token::TokenKind;
use ruff_python_ast::visitor::{Visitor, walk_stmt};
use ruff_python_ast::{Expr, PySourceType, Stmt};
use ruff_text_size::Ranged;

use crate::depth;
use crate::uses::range;

/// In the order of the file, a body before those inside it.
#[derive(Debug, Default)]
pub struct Parts {
    /// With the docstrings.
    pub comments: Vec<Range<usize>>,
    pub function_bodies: Vec<Range<usize>>,
    pub class_bodies: Vec<Range<usize>>,
    pub class_names: Vec<Range<usize>>,
}

/// Code that is nested too deeply gives none.
pub fn parts(source: &str) -> Parts {
    depth::with_stack(source, || read(source)).unwrap_or_default()
}

fn read(source: &str) -> Parts {
    let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
    let comments = parsed.tokens().iter().filter(|token| token.kind() == TokenKind::Comment);
    let mut parts = Parts {
        comments: comments.map(|token| range(token.range())).collect(),
        ..Parts::default()
    };
    parts.add_docstring(parsed.suite());
    parts.visit_body(parsed.suite());
    parts.comments.sort_unstable_by_key(|comment| comment.start);
    parts
}

fn place_of(body: &[Stmt]) -> Option<Range<usize>> {
    let (first, last) = (body.first()?, body.last()?);
    Some(first.start().to_usize()..last.end().to_usize())
}

impl Parts {
    fn add_docstring(&mut self, body: &[Stmt]) {
        if let Some(Stmt::Expr(first)) = body.first()
            && let Expr::StringLiteral(text) = &*first.value
        {
            self.comments.push(range(text.range()));
        }
    }
}

impl<'a> Visitor<'a> for Parts {
    fn visit_stmt(&mut self, stmt: &'a Stmt) {
        match stmt {
            Stmt::FunctionDef(function) => {
                self.function_bodies.extend(place_of(&function.body));
                self.add_docstring(&function.body);
            }
            Stmt::ClassDef(class) => {
                self.class_bodies.extend(place_of(&class.body));
                self.class_names.push(range(class.name.range()));
                self.add_docstring(&class.body);
            }
            _ => {}
        }
        walk_stmt(self, stmt);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_the_places_in_a_text() {
        let source = "\"\"\"é.\"\"\"\n# one\nclass A(B):\n    '''two'''\n    def f(self, a=1):  # three\n        return \"# no\"\n";
        let found = parts(source);
        let texts = |places: &[Range<usize>]| -> Vec<String> {
            places.iter().map(|place| source[place.clone()].to_owned()).collect()
        };
        assert_eq!(texts(&found.comments), ["\"\"\"é.\"\"\"", "# one", "'''two'''", "# three"]);
        assert_eq!(texts(&found.function_bodies), ["return \"# no\""]);
        assert_eq!(texts(&found.class_names), ["A"]);
        assert!(texts(&found.class_bodies)[0].starts_with("'''two'''\n    def f"));
        assert_eq!(parts("def f(:\n").class_names.len(), 0);
    }
}
