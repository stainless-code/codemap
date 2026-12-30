//! Deeply nested code. The parser and the walk call themselves for each level,
//! and a stack that is full ends the whole process. So the stack is made large
//! enough before a file is read.

use ruff_python_ast::token::TokenKind;
use ruff_python_parser::{Mode, lexer};

/// The worst that was measured is 1.3 KB in a release, for brackets.
const STACK_PER_LEVEL: usize = if cfg!(debug_assertions) { 24 * 1024 } else { 3 * 1024 };
const STACK_FOR_ANY_FILE: usize = 512 * 1024;
/// Memory that is reserved, and only used as far as the code is really nested.
const LARGEST_STACK: usize = 1024 * 1024 * 1024;
/// Of such a file, no byte needs a look: it can't be nested deeply enough.
const SMALL: usize = 2 * 1024;

/// Gives `read` enough stack for `source`. `None` if there is no stack that is
/// large enough for sure.
pub(crate) fn with_stack<T>(source: &str, read: impl FnOnce() -> T) -> Option<T> {
    let levels = if source.len() <= SMALL { source.len() } else { most_levels(source) };
    // With 32 bits, the largest number is only 4 GB.
    let needed = levels.saturating_mul(STACK_PER_LEVEL).saturating_add(STACK_FOR_ANY_FILE);
    (needed <= LARGEST_STACK).then(|| stacker::maybe_grow(needed, needed, read))
}

/// At most how deep the parser goes. Within a statement, every token but a comma
/// may open a level that only a bracket or the end of the statement closes.
fn most_levels(source: &str) -> usize {
    let mut lexer = lexer::lex(source, Mode::Module);
    let mut around = Vec::new();
    let (mut open, mut most, mut blocks) = (0_usize, 0, 0_usize);
    loop {
        match lexer.next_token() {
            TokenKind::EndOfFile => return most.max(open + blocks),
            TokenKind::Lpar
            | TokenKind::Lsqb
            | TokenKind::Lbrace
            | TokenKind::FStringStart
            | TokenKind::TStringStart => {
                around.push(open);
                open += 1;
            }
            TokenKind::Rpar
            | TokenKind::Rsqb
            | TokenKind::Rbrace
            | TokenKind::FStringEnd
            | TokenKind::TStringEnd => {
                most = most.max(open + blocks);
                open = around.pop().unwrap_or(0);
            }
            TokenKind::Comma => {
                most = most.max(open + blocks);
                open = around.last().map_or(0, |outer| outer + 1);
            }
            TokenKind::Newline | TokenKind::Semi => {
                most = most.max(open + blocks);
                open = 0;
                around.clear();
            }
            TokenKind::Indent => blocks += 1,
            TokenKind::Dedent => blocks = blocks.saturating_sub(1),
            TokenKind::Comment | TokenKind::NonLogicalNewline => {}
            _ => open += 1,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_is_open_at_once_counts() {
        assert!(most_levels("x = [1, 2, 3, 4, 5, 6, 7, 8]\n".repeat(100).as_str()) < 10);
        let brackets = format!("x = {}{}\n", "(".repeat(500), ")".repeat(500));
        assert!((500..520).contains(&most_levels(&brackets)));
        // A bracket in a text closes nothing.
        let texts = format!("x = {}{}\n", "(\")\" + ".repeat(500), "1)".repeat(500));
        assert!(most_levels(&texts) >= 500);
    }
}
