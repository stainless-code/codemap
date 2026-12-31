//! Deeply nested code. The parser, the walk and the end of a tree call themselves
//! for each level, and a stack that is full ends the whole process. The parser
//! gives up after 64 brackets, but not after a hundred thousand `else if` or `!`.

use crate::scan::{Piece, pieces};

/// The worst that was measured is 5.7 KB in a release, for `else if`.
const STACK_PER_LEVEL: usize = if cfg!(debug_assertions) { 24 * 1024 } else { 7 * 1024 };
const STACK_FOR_ANY_FILE: usize = 4 * 1024 * 1024;
/// Memory that is reserved, and only used as far as the code is really nested.
const LARGEST_STACK: usize = 1024 * 1024 * 1024;

/// Gives `read` enough stack for `source`. `None` if there is no stack that is
/// large enough for sure.
pub(crate) fn with_stack<T>(source: &str, read: impl FnOnce() -> T) -> Option<T> {
    // With 32 bits, the largest number is only 4 GB.
    let needed =
        most_levels(source).saturating_mul(STACK_PER_LEVEL).saturating_add(STACK_FOR_ANY_FILE);
    (needed <= LARGEST_STACK).then(|| stacker::maybe_grow(needed, needed, read))
}

/// At most how deep the parser goes. Within a statement, every sign and every open
/// bracket may be a level, and so may each `else` of the file.
fn most_levels(source: &str) -> usize {
    let mut around = Vec::new();
    let (mut open, mut most, mut elses) = (0_usize, 0, 0_usize);
    let mut before = Piece::LineBreak;
    for (_, piece) in pieces(source) {
        let is_end = match piece {
            Piece::Sign(b',' | b';') => true,
            // The end of a statement, unless a sign is still waiting for more.
            Piece::LineBreak => {
                !matches!(before, Piece::Sign(sign) if !matches!(sign, b')' | b']' | b'}'))
            }
            _ => false,
        };
        match piece {
            _ if is_end => {
                most = most.max(open);
                open = around.last().map_or(0, |outer| outer + 1);
            }
            Piece::Sign(b'(' | b'[' | b'{') => {
                around.push(open);
                open += 1;
            }
            Piece::Sign(b')' | b']' | b'}') => {
                most = most.max(open);
                open = around.pop().unwrap_or(0);
            }
            Piece::Word("else") => elses += 1,
            // The type `func() func() int` has a level for each word.
            Piece::Sign(_) | Piece::Word("func") => open += 1,
            Piece::Word(_) | Piece::Text | Piece::LineBreak => {}
        }
        if piece != Piece::LineBreak {
            before = piece;
        }
    }
    most.max(open) + elses
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_is_open_at_once_counts() {
        let lines = "x := []int{1, 2, 3, 4, 5, 6}\n// ----- a line -----\ny = \"((((\"\n";
        assert!(most_levels(&lines.repeat(100)) < 12);
        let deep = format!("x := {}a\n", "!".repeat(500));
        assert!((500..510).contains(&most_levels(&deep)));
        // What an open bracket stands in is still open.
        let sum = format!("x := {}1\n", "f(a, b) + ".repeat(500));
        assert!(most_levels(&sum) >= 500);
        assert!(most_levels(&"} else if a {\n".repeat(500)) >= 500);
        assert!(most_levels(&format!("x := {}a\n", "!\n".repeat(500))) >= 500);
    }
}
