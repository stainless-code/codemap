//! Deeply nested code. The parser, the walk and the end of a tree call themselves
//! for each level, and a stack that is full ends the whole process.

/// The worst that was measured is 2.1 KB in a release, for brackets.
const STACK_PER_LEVEL: usize = if cfg!(debug_assertions) { 40 * 1024 } else { 6 * 1024 };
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

/// At most how deep the parser goes. Between two commas or semicolons, every sign
/// and every open bracket may be a level, and so may each `else` of the file.
fn most_levels(source: &str) -> usize {
    let mut around = Vec::new();
    let (mut open, mut most, mut elses) = (0_usize, 0, 0_usize);
    for piece in pieces(source) {
        match piece {
            b'(' | b'[' | b'{' => {
                around.push(open);
                open += 1;
            }
            b')' | b']' | b'}' => {
                most = most.max(open);
                open = around.pop().unwrap_or(0);
            }
            b',' | b';' => {
                most = most.max(open);
                open = around.last().map_or(0, |outer| outer + 1);
            }
            b'e' => elses += 1,
            _ => open += 1,
        }
    }
    most.max(open) + elses
}

/// The signs of the code, and an `e` for each `else`. Without comments and texts.
fn pieces(source: &str) -> impl Iterator<Item = u8> + '_ {
    let bytes = source.as_bytes();
    let mut at = 0;
    std::iter::from_fn(move || {
        loop {
            let byte = *bytes.get(at)?;
            let start = at;
            at += 1;
            match byte {
                b'/' if bytes.get(at) == Some(&b'/') => at = end_of_line(bytes, at),
                b'/' if bytes.get(at) == Some(&b'*') => at = end_of_comment(bytes, at + 1),
                b'"' => at = end_of_text(bytes, at),
                b'r' if starts_raw_text(bytes, start) => at = end_of_raw_text(bytes, at),
                // `'('` is a character, `'a` a lifetime.
                b'\'' => {
                    if bytes.get(at) == Some(&b'\\') {
                        at = end_of_character(bytes, at + 2);
                    } else if bytes.get(at + 1) == Some(&b'\'') {
                        at += 2;
                    }
                }
                byte if is_word(byte) => {
                    while bytes.get(at).is_some_and(|&byte| is_word(byte)) {
                        at += 1;
                    }
                    if &bytes[start..at] == b"else" {
                        return Some(b'e');
                    }
                }
                byte if byte.is_ascii_punctuation() => return Some(byte),
                _ => {}
            }
        }
    })
}

const fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || byte >= 0x80
}

fn end_of_line(bytes: &[u8], from: usize) -> usize {
    bytes[from..].iter().position(|&byte| byte == b'\n').map_or(bytes.len(), |end| from + end)
}

/// A comment can hold another one.
fn end_of_comment(bytes: &[u8], from: usize) -> usize {
    let (mut at, mut open) = (from, 1);
    while open > 0 && at < bytes.len() {
        match &bytes[at..bytes.len().min(at + 2)] {
            b"/*" => (at, open) = (at + 2, open + 1),
            b"*/" => (at, open) = (at + 2, open - 1),
            _ => at += 1,
        }
    }
    at
}

fn end_of_text(bytes: &[u8], from: usize) -> usize {
    let mut at = from;
    while let Some(&byte) = bytes.get(at) {
        at += if byte == b'\\' { 2 } else { 1 };
        if byte == b'"' {
            break;
        }
    }
    at.min(bytes.len())
}

/// `'\n'` and `'\u{1f600}'`
fn end_of_character(bytes: &[u8], from: usize) -> usize {
    const LONGEST: usize = 12;
    let end = (from..bytes.len().min(from + LONGEST)).find(|&at| bytes[at] == b'\'');
    end.map_or_else(|| from.min(bytes.len()), |end| end + 1)
}

/// `r"…"` and `r#"…"#`, also behind a `b`, but not the name `r#type`.
fn starts_raw_text(bytes: &[u8], at: usize) -> bool {
    let is_part_of_name = at > 0 && is_word(bytes[at - 1]) && !matches!(bytes[at - 1], b'b' | b'c');
    let after = bytes[at + 1..].iter().find(|&&byte| byte != b'#');
    !is_part_of_name && after == Some(&b'"')
}

fn end_of_raw_text(bytes: &[u8], from: usize) -> usize {
    let signs = bytes[from..].iter().take_while(|&&byte| byte == b'#').count();
    let mut at = from + signs + 1;
    while at < bytes.len() {
        let behind = &bytes[at + 1..bytes.len().min(at + 1 + signs)];
        if bytes[at] == b'"' && behind.len() == signs && behind.iter().all(|&byte| byte == b'#') {
            return at + 1 + signs;
        }
        at += 1;
    }
    at.min(bytes.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_is_open_at_once_counts() {
        let lines = "let x = [1, 2, 3, 4, 5];\n// ----- a line -----\nlet y = \"((((\";\n";
        assert!(most_levels(&lines.repeat(100)) < 12);
        let texts =
            "let a = '('; let b = '\\''; let c = r#\"((\"(\"#; let d = b\"((\"; fn f<'a>() {}\n";
        assert!(most_levels(&texts.repeat(100)) < 12);
        let deep = format!("let x = {}a;\n", "!".repeat(500));
        assert!((500..510).contains(&most_levels(&deep)));
        let sum = format!("let x = {}1;\n", "f(a, b) + ".repeat(500));
        assert!(most_levels(&sum) >= 500);
        assert!(most_levels(&"} else if a {\n".repeat(500)) >= 500);
    }
}
