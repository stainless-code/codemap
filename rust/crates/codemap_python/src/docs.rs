//! Docstrings.

use ruff_python_ast::{Expr, ExprStringLiteral, Stmt};

/// The text at the start of a module, a class or a function.
pub(crate) fn docstring(body: &[Stmt]) -> Option<&ExprStringLiteral> {
    let Stmt::Expr(first) = body.first()? else { return None };
    match &*first.value {
        Expr::StringLiteral(text) => Some(text),
        _ => None,
    }
}

pub(crate) fn without_docstring(body: &[Stmt]) -> &[Stmt] {
    if docstring(body).is_some() { &body[1..] } else { body }
}

/// Without the indentation of the code, as `inspect.cleandoc` does it.
pub(crate) fn clean(text: &str) -> String {
    let text = text.replace('\t', "        ");
    let mut lines = text.split('\n').map(|line| line.trim_end_matches([' ', '\r']));
    let first = lines.next().unwrap_or_default().trim_start_matches(' ');
    let rest: Vec<&str> = lines.collect();
    let indent = |line: &&str| line.len() - line.trim_start_matches(' ').len();
    let margin = rest.iter().filter(|line| !line.is_empty()).map(indent).min().unwrap_or(0);
    let rest = rest.iter().map(|line| line.get(margin..).unwrap_or_default());
    let cleaned: Vec<&str> = std::iter::once(first).chain(rest).collect();
    cleaned.join("\n").trim_matches('\n').to_owned()
}

#[cfg(test)]
mod tests {
    use super::clean;

    #[test]
    fn the_indentation_of_the_code_goes() {
        let text = "Sends it.\n\n    Args:\n        body: äöü\n    ";
        assert_eq!(clean(text), "Sends it.\n\nArgs:\n    body: äöü");
        assert_eq!(clean("\n    One line.\n    "), "One line.");
        assert_eq!(clean(""), "");
    }
}
