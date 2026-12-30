//! Deeply nested code. oxc and the walk call themselves for each level, and a
//! stack that is full ends the whole process. So the stack is made large enough
//! before a file is read, from an estimate that is never too low.

/// The worst that was measured is 1,054 bytes in a release and 1,327 in a debug
/// build, for `yield yield …` and `new new …`.
const STACK_PER_TOKEN: usize = 2 * 1024;
const STACK_FOR_ANY_FILE: usize = 256 * 1024;
/// Memory that is reserved, and only used as far as the code is really nested.
const LARGEST_STACK: usize = 1024 * 1024 * 1024;
/// A bracket takes the stack of about six other tokens.
const TOKENS_PER_BRACKET: usize = 6;

/// Gives `read` enough stack for `source`. `None` if there is no stack that is
/// large enough for sure.
pub(crate) fn with_stack<T>(source: &str, read: impl FnOnce() -> T) -> Option<T> {
    let needed = STACK_FOR_ANY_FILE + most_open_tokens(source).saturating_mul(STACK_PER_TOKEN);
    (needed <= LARGEST_STACK).then(|| stacker::maybe_grow(needed, needed, read))
}

/// At most how many tokens the parser is in the middle of. Every token may open a
/// level, and only a closed bracket, a `,` or a `;` ends one for sure. Text counts
/// like code, because telling them apart needs a parser.
fn most_open_tokens(source: &str) -> usize {
    let mut around = Vec::new();
    let mut open = 0;
    let mut most = 0;
    let mut is_in_word = false;
    for &byte in source.as_bytes() {
        let was_in_word = is_in_word;
        is_in_word = byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$' | 0x80..);
        match byte {
            _ if is_in_word => open += usize::from(!was_in_word),
            b'(' | b'[' | b'{' => {
                open += TOKENS_PER_BRACKET;
                around.push(open);
            }
            b'<' => open += TOKENS_PER_BRACKET,
            b',' | b';' => {
                most = most.max(open);
                open = around.last().copied().unwrap_or(0);
            }
            b')' | b']' | b'}' => {
                most = most.max(open);
                open = around.pop().unwrap_or(0);
            }
            b' ' | b'\n' | b'\r' | b'\t' => {}
            _ => open += 1,
        }
    }
    most.max(open)
}
