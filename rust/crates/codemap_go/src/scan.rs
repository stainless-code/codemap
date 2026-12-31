//! Reads a text without a parser, also a broken one: only as far as to tell code
//! from texts and comments.

use std::ops::Range;

/// A piece of code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Piece<'a> {
    /// A name, a word or a number.
    Word(&'a str),
    /// A text or a character in quotes.
    Text,
    Sign(u8),
    LineBreak,
}

/// Without comments and spaces. A text without an end goes up to the end of the
/// line, or of the file for one in `` ` ``.
pub(crate) fn pieces(source: &str) -> impl Iterator<Item = (Range<usize>, Piece<'_>)> {
    let mut at = 0;
    std::iter::from_fn(move || {
        loop {
            let start = at;
            let rest = &source.as_bytes()[at..];
            let piece = match *rest.first()? {
                b'/' if rest.starts_with(b"//") => {
                    at += until(rest, b'\n');
                    continue;
                }
                b'/' if rest.starts_with(b"/*") => {
                    at += source[at..].find("*/").map_or(rest.len(), |end| end + 2);
                    continue;
                }
                b'\n' => {
                    at += 1;
                    Piece::LineBreak
                }
                byte if byte.is_ascii_whitespace() => {
                    at += 1;
                    continue;
                }
                b'`' => {
                    at = source.len().min(at + 1 + until(&rest[1..], b'`') + 1);
                    Piece::Text
                }
                b'"' | b'\'' => {
                    at += quoted(rest);
                    Piece::Text
                }
                byte if is_word(byte) => {
                    let length = rest.iter().position(|byte| !is_word(*byte));
                    at += length.unwrap_or(rest.len());
                    Piece::Word(&source[start..at])
                }
                byte => {
                    at += 1;
                    Piece::Sign(byte)
                }
            };
            return Some((start..at, piece));
        }
    })
}

const fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_' || !byte.is_ascii()
}

fn until(bytes: &[u8], end: u8) -> usize {
    bytes.iter().position(|&byte| byte == end).unwrap_or(bytes.len())
}

/// How long a text in quotes is.
fn quoted(bytes: &[u8]) -> usize {
    let mut at = 1;
    while let Some(&byte) = bytes.get(at) {
        match byte {
            b'\n' => return at,
            byte if byte == bytes[0] => return at + 1,
            b'\\' if bytes.get(at + 1).is_some_and(|next| *next != b'\n') => at += 2,
            _ => at += 1,
        }
    }
    bytes.len()
}

/// The texts in `` ` `` with more than one line, which may hold code of their own.
/// Nothing if one has no end: then nobody knows what is a text.
pub(crate) fn long_texts(source: &str) -> Vec<Range<usize>> {
    let texts = pieces(source).filter(|(_, piece)| *piece == Piece::Text).map(|(place, _)| place);
    let raw: Vec<_> = texts.filter(|place| source[place.clone()].starts_with('`')).collect();
    let is_open = |place: &Range<usize>| place.len() < 2 || !source[place.clone()].ends_with('`');
    if raw.last().is_some_and(is_open) {
        return Vec::new();
    }
    raw.into_iter().filter(|place| source[place.clone()].contains('\n')).collect()
}

/// `})` for `f(func() {`: what is missing at the end.
pub(crate) fn missing_ends(source: &str) -> String {
    let mut open = Vec::new();
    for (_, piece) in pieces(source) {
        match piece {
            Piece::Sign(b'(') => open.push(')'),
            Piece::Sign(b'[') => open.push(']'),
            Piece::Sign(b'{') => open.push('}'),
            Piece::Sign(b')' | b']' | b'}') => drop(open.pop()),
            _ => {}
        }
    }
    open.iter().rev().collect()
}

#[cfg(test)]
mod tests {
    use super::{Piece, long_texts, missing_ends, pieces};

    #[test]
    fn only_code_counts() {
        let source = "a1 (\"\\\"(\" /* ( */ `(\n(` 'ä' // (\n\"no end\nb";
        let found: Vec<Piece> = pieces(source).map(|(_, piece)| piece).collect();
        let expected = [
            Piece::Word("a1"),
            Piece::Sign(b'('),
            Piece::Text,
            Piece::Text,
            Piece::Text,
            Piece::LineBreak,
            Piece::Text,
            Piece::LineBreak,
            Piece::Word("b"),
        ];
        assert_eq!(found, expected);
        assert_eq!(pieces("`no end").count(), 1);
        assert_eq!(pieces("\"\\").count(), 1);
        let texts = |source: &str| {
            let found = long_texts(source).into_iter().map(|place| source[place].to_owned());
            found.collect::<Vec<_>>()
        };
        assert_eq!(texts("`a` + `b\nc` + d"), ["`b\nc`"]);
        assert_eq!(texts("`a\n` + `b\nc"), Vec::<String>::new());
        assert_eq!(missing_ends("f(a[1], func() {"), "})");
    }
}
