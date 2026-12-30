//! Deeply nested code. oxc and the walk call themselves for each level, and a
//! stack that is full ends the whole process. So the stack is made large enough
//! before a file is read, from an estimate that is never too low.

mod exact;

use crate::parse::Lang;

/// The worst that was measured is 1,054 bytes in a release and 1,327 in a debug
/// build, for `yield yield …` and `new new …`.
const STACK_PER_TOKEN: usize = 2 * 1024;
const STACK_FOR_ANY_FILE: usize = 256 * 1024;
/// Memory that is reserved, and only used as far as the code is really nested.
const LARGEST_STACK: usize = 1024 * 1024 * 1024;
/// A bracket takes the stack of about six other tokens.
const TOKENS_PER_BRACKET: u8 = 6;

/// Gives `read` enough stack for `source`. `None` if there is no stack that is
/// large enough for sure.
pub(crate) fn with_stack<T>(source: &str, lang: Lang, read: impl FnOnce() -> T) -> Option<T> {
    Stack::for_code(source, lang).map(|stack| stack.run(read))
}

/// How many bytes of stack some code needs.
#[derive(Clone, Copy)]
pub(crate) struct Stack(usize);

impl Stack {
    /// For an empty tree.
    pub(crate) const SMALLEST: Self = Self::for_tokens(0);

    pub(crate) fn for_code(source: &str, lang: Lang) -> Option<Self> {
        let is_possible = |stack: &Self| stack.0 <= LARGEST_STACK;
        // The second one is slower. It is mostly for a large file with many
        // short declarations.
        Some(Self::for_tokens(most_open_tokens(source))).filter(is_possible).or_else(|| {
            exact::most_open_tokens(source, lang).map(Self::for_tokens).filter(is_possible)
        })
    }

    const fn for_tokens(tokens: usize) -> Self {
        Self(STACK_FOR_ANY_FILE + tokens.saturating_mul(STACK_PER_TOKEN))
    }

    pub(crate) fn run<T>(self, read: impl FnOnce() -> T) -> T {
        stacker::maybe_grow(self.0, self.0, read)
    }
}

/// At most how many tokens the parser is in the middle of. Every token may open a
/// level, and only a closed bracket, a `,` or a `;` ends one for sure. Text counts
/// like code, because telling them apart needs a parser.
fn most_open_tokens(source: &str) -> usize {
    let mut around = Vec::new();
    let mut open = 0;
    let mut most = 0;
    let mut was_word = 0;
    for &byte in source.as_bytes() {
        let kind = KINDS[usize::from(byte)];
        // A word counts once, at its first letter.
        let is_word = usize::from(kind == WORD);
        open += usize::from(kind & TOKENS) - (is_word & was_word);
        was_word = is_word;
        if kind & (OPENS | CLOSES | SEPARATES) == 0 {
            continue;
        }
        if kind & OPENS != 0 {
            around.push(open);
            continue;
        }
        most = most.max(open);
        let outer = if kind & CLOSES == 0 { around.last().copied() } else { around.pop() };
        open = outer.unwrap_or(0);
    }
    most.max(open)
}

/// The part of a kind that says how many tokens it counts for.
const TOKENS: u8 = 0b111;
const OPENS: u8 = 1 << 3;
const CLOSES: u8 = 1 << 4;
const SEPARATES: u8 = 1 << 5;
const WORD: u8 = 1 << 6 | 1;

const KINDS: [u8; 256] = kinds();

const fn kinds() -> [u8; 256] {
    let mut kinds = [1; 256];
    let mut byte: u8 = 0;
    loop {
        kinds[byte as usize] = match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b'$' | 0x80.. => WORD,
            b'(' | b'[' | b'{' => OPENS | TOKENS_PER_BRACKET,
            b')' | b']' | b'}' => CLOSES,
            b',' | b';' => SEPARATES,
            b'<' => TOKENS_PER_BRACKET,
            b' ' | b'\n' | b'\r' | b'\t' => 0,
            _ => 1,
        };
        if byte == u8::MAX {
            return kinds;
        }
        byte += 1;
    }
}
