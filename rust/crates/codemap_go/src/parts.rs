//! Where the comments and bodies are in a text, for whoever compares two versions of it.

use std::ops::Range;

use gosyn::ast::Declaration;
use gosyn::token::TokenKind;

use crate::parse::{Parsed, with_tree};

#[derive(Debug, Default)]
pub struct Parts {
    pub comments: Vec<Range<usize>>,
    /// Of functions and methods, from their `{` on.
    pub function_bodies: Vec<Range<usize>>,
    /// The tokens of each line without its comments, with one space in between. So what
    /// `gofmt` moves is no difference.
    pub code_lines: Vec<String>,
}

/// A file that can't be read has none.
pub fn parts(source: &str) -> Parts {
    with_tree(source, &mut |parsed| of(source, parsed)).unwrap_or_default()
}

fn of(source: &str, parsed: &Parsed) -> Parts {
    let byte = |place: usize| parsed.places.byte(place) as usize;
    let mut found = Parts {
        code_lines: vec![String::new(); source.matches('\n').count() + 1],
        ..Parts::default()
    };
    let (mut line, mut seen) = (0, 0);
    for token in parsed.places.all() {
        let place = byte(token.start)..byte(token.end);
        if token.kind == TokenKind::Comment {
            found.comments.push(place);
            continue;
        }
        let Some(text) = source.get(place.clone()).filter(|text| !text.trim_ascii().is_empty())
        else {
            continue;
        };
        line += source[seen..place.start].matches('\n').count();
        seen = place.start;
        // A text in backquotes can have several lines.
        for (at, part) in text.split('\n').enumerate() {
            let code = &mut found.code_lines[line + at];
            if !code.is_empty() {
                code.push(' ');
            }
            code.push_str(part);
        }
    }
    found.function_bodies = parsed
        .file
        .decl
        .iter()
        .filter_map(|declaration| match declaration {
            Declaration::Function(function) => function.body.as_ref(),
            _ => None,
        })
        .map(|body| byte(body.pos.0)..byte(body.pos.1) + 1)
        .collect();
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_the_places_in_a_text() {
        let source =
            "package a // é\n\nvar  a  = `x\n  y`\n\nfunc f(n int) int { return n } /* z */\n";
        let found = parts(source);
        let comments: Vec<&str> =
            found.comments.iter().map(|place| &source[place.clone()]).collect();
        assert_eq!(comments, ["// é", "/* z */"]);
        assert_eq!(&source[found.function_bodies[0].clone()], "{ return n }");
        assert_eq!(
            found.code_lines,
            ["package a", "", "var a = `x", "  y`", "", "func f ( n int ) int { return n }", ""]
        );
        let spaced = "package a\n\nvar a = `x\n  y`\n\nfunc f( n  int ) int {return n}\n";
        assert_eq!(parts(spaced).code_lines, found.code_lines);
        assert_eq!(parts("package a\nfunc {").comments.len(), 0);
    }
}
