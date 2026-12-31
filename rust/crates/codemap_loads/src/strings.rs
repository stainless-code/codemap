//! The texts in quotes of any script, without a parser: quick enough to look
//! into every file of a project.

/// A text in quotes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Quoted<'a> {
    /// Where the quote is, in bytes.
    pub start: usize,
    pub text: &'a str,
}

impl Quoted<'_> {
    /// So far a call and its brackets can begin before a text.
    pub(crate) const BEFORE: usize = 200;

    /// What stands before it, as far as somebody has to look.
    pub fn before<'a>(&self, source: &'a str) -> &'a str {
        let mut from = self.start.saturating_sub(Self::BEFORE);
        while !source.is_char_boundary(from) {
            from += 1;
        }
        &source[from..self.start]
    }
}

/// Those that stand in no comment, on one line. In a template, `${…}` is part of
/// the text.
pub fn strings_in(source: &str) -> impl Iterator<Item = Quoted<'_>> {
    let bytes = source.as_bytes();
    let mut at = 0;
    std::iter::from_fn(move || {
        while let Some(&byte) = bytes.get(at) {
            match (byte, bytes.get(at + 1)) {
                (b'/', Some(b'/')) => at = end_of(bytes, at, b"\n"),
                (b'/', Some(b'*')) => at = end_of(bytes, at + 2, b"*/"),
                (b'\\', _) => at += 2,
                (b'"' | b'\'' | b'`', _) => {
                    let start = at;
                    let rest = &bytes[at + 1..];
                    let end = rest.iter().position(|&next| next == byte || next == b'\n');
                    let Some(length) = end.filter(|&end| rest[end] == byte) else {
                        // An apostrophe, or a text of several lines.
                        at += 1;
                        continue;
                    };
                    at = start + length + 2;
                    return Some(Quoted { start, text: &source[start + 1..=start + length] });
                }
                _ => at += 1,
            }
        }
        None
    })
}

/// Behind the first `end` from `at` on.
fn end_of(bytes: &[u8], at: usize, end: &[u8]) -> usize {
    let rest = bytes.get(at..).unwrap_or_default();
    let found = rest.windows(end.len()).position(|window| window == end);
    found.map_or(bytes.len(), |found| at + found + end.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_texts_in_quotes() {
        for (source, texts) in [
            ("load('a', \"b\", `c`)", &["a", "b", "c"][..]),
            ("// 'a'\nx('b') // 'c'\n/* 'd'\n 'e' */ 'f'", &["b", "f"]),
            ("<p>don't</p>\nload('a')", &["a"]),
            ("'http://a' + `${b}` + '' + 'é'", &["http://a", "${b}", "", "é"]),
            ("'", &[]),
            ("/* 'a'", &[]),
            ("'a\\", &[]),
        ] {
            let found: Vec<&str> = strings_in(source).map(|found| found.text).collect();
            assert_eq!(found, texts, "{source}");
        }
        assert_eq!(strings_in("a('b')").next(), Some(Quoted { start: 2, text: "b" }));
    }
}
