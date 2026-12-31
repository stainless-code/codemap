//! What a text in quotes says.

use std::borrow::Cow;

pub(crate) fn unquote(literal: &str) -> Cow<'_, str> {
    if let Some(raw) = literal.strip_prefix('`') {
        let raw = raw.strip_suffix('`').unwrap_or(raw);
        return if raw.contains('\r') { raw.replace('\r', "").into() } else { raw.into() };
    }
    let text = literal.strip_prefix('"').and_then(|text| text.strip_suffix('"'));
    let text = text.unwrap_or(literal);
    if text.contains('\\') { unescape(text).into() } else { text.into() }
}

fn unescape(text: &str) -> String {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text;
    while let Some((before, after)) = rest.split_once('\\') {
        bytes.extend_from_slice(before.as_bytes());
        let mut chars = after.chars();
        let plain = match chars.next() {
            Some('a') => b'\x07',
            Some('b') => b'\x08',
            Some('f') => b'\x0c',
            Some('n') => b'\n',
            Some('r') => b'\r',
            Some('t') => b'\t',
            Some('v') => b'\x0b',
            Some(code) => {
                rest = add_code(code, after, &mut bytes);
                continue;
            }
            None => break,
        };
        bytes.push(plain);
        rest = chars.as_str();
    }
    bytes.extend_from_slice(rest.as_bytes());
    String::from_utf8_lossy(&bytes).into_owned()
}

/// `x41`, `101`, `u00e4` or `U0001f600`. Gives what follows.
fn add_code<'a>(kind: char, after: &'a str, bytes: &mut Vec<u8>) -> &'a str {
    let (start, length, radix) = match kind {
        'x' => (1, 2, 16),
        'u' => (1, 4, 16),
        'U' => (1, 8, 16),
        '0'..='7' => (0, 3, 8),
        // `\\`, `\'` and `\"` mean the second one.
        _ => {
            return after.strip_prefix(['\\', '\'', '"']).map_or(after, |rest| {
                bytes.push(after.as_bytes()[0]);
                rest
            });
        }
    };
    let digits = after.get(start..start + length);
    let Some(code) = digits.and_then(|digits| u32::from_str_radix(digits, radix).ok()) else {
        return after;
    };
    match kind {
        'u' | 'U' => {
            let c = char::from_u32(code).unwrap_or(char::REPLACEMENT_CHARACTER);
            bytes.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
        }
        _ => bytes.push(u8::try_from(code).unwrap_or(b'?')),
    }
    &after[start + length..]
}

/// Each run of spaces and line breaks becomes one space.
pub(crate) fn on_one_line(text: &str) -> String {
    if !text.contains(['\n', '\r', '\t']) {
        return text.to_owned();
    }
    text.split_ascii_whitespace().collect::<Vec<_>>().join(" ")
}

/// The same for a type, whose fields can stand on a line each: `struct { a int; b string }`.
pub(crate) fn type_on_one_line(text: &str) -> String {
    if !text.contains('\n') {
        return on_one_line(text);
    }
    let lines = text.split('\n').map(|line| line.split("//").next().unwrap_or_default());
    let lines = lines.map(on_one_line).filter(|line| !line.is_empty());
    lines.fold(String::new(), |mut whole, line| {
        let goes_on = whole.is_empty() || whole.ends_with(['{', '(', ',', ';', '[']);
        if !goes_on && !line.starts_with(['}', ')']) {
            whole.push(';');
        }
        if !whole.is_empty() {
            whole.push(' ');
        }
        whole + line.trim_ascii()
    })
}

#[cfg(test)]
mod tests {
    use super::{type_on_one_line, unquote};

    #[test]
    fn a_type_keeps_its_fields_apart() {
        let text = "[]struct {\n\t\tin   Event // comes\n\n\t\twant string\n\t}";
        assert_eq!(type_on_one_line(text), "[]struct { in Event; want string }");
        assert_eq!(
            type_on_one_line("func(\n\ta int,\n\tb int,\n) error"),
            "func( a int, b int, ) error"
        );
    }

    #[test]
    fn a_text_is_what_go_makes_of_it() {
        for (literal, expected) in [
            (r#""a b""#, "a b"),
            ("`a\\n\"b\"`", "a\\n\"b\""),
            ("`a\r\nb`", "a\nb"),
            (r#""a\tb\\c\"d""#, "a\tb\\c\"d"),
            (r#""\u00e4\U0001f600\x41\101""#, "ä😀AA"),
            // The bytes of one character.
            (r#""\xc3\xa4!""#, "ä!"),
            (r#""\n""#, "\n"),
        ] {
            assert_eq!(unquote(literal), expected, "{literal}");
        }
    }
}
