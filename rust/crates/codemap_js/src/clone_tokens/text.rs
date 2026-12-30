//! Texts in the code. Only a hash of them goes into the index, because they may
//! hold what nobody should find there.

use sha2::{Digest, Sha256};

const TAB: u16 = 9;
const LF: u16 = 10;
const CR: u16 = 13;
const SPACE: u16 = 32;

/// `name` and a hash of `name` with the text.
///
/// The text is UTF-16, so that two halves of a surrogate pair stay different.
pub(super) fn hashed(name: &str, text: impl Iterator<Item = u16>) -> String {
    const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const KEPT: usize = 11;
    let bytes: Vec<u8> = name.encode_utf16().chain(text).flat_map(u16::to_le_bytes).collect();
    let hash = Sha256::digest(bytes);
    let mut token = String::with_capacity(name.len() + KEPT);
    token.push_str(name);
    let digits = hash.chunks(3).flat_map(|three| {
        let bits = three.iter().fold(0, |bits, &byte| bits << 8 | usize::from(byte));
        [18, 12, 6, 0].map(|shift| char::from(DIGITS[bits >> shift & 63]))
    });
    token.extend(digits.take(KEPT));
    token
}

/// The text of a JSON string.
pub(super) fn units(json: &str) -> impl Iterator<Item = u16> {
    strings(json).0
}

/// The texts of two JSON strings with nothing between them.
pub(super) fn strings(json: &str) -> (impl Iterator<Item = u16>, impl Iterator<Item = u16>) {
    let end = end_of_string(json);
    (unescape(&json[1..end]), unescape(json[end + 1..].trim_matches('"')))
}

fn end_of_string(json: &str) -> usize {
    let mut is_escaped = false;
    let end = json.bytes().skip(1).position(|byte| {
        let is_end = byte == b'"' && !is_escaped;
        is_escaped = byte == b'\\' && !is_escaped;
        is_end
    });
    end.expect("oxc ends each string") + 1
}

fn unescape(json: &str) -> impl Iterator<Item = u16> {
    let mut units = json.encode_utf16();
    std::iter::from_fn(move || {
        let unit = units.next()?;
        if unit != u16::from(b'\\') {
            return Some(unit);
        }
        let escaped = units.next()?;
        Some(match u8::try_from(escaped) {
            Ok(b'b') => 8,
            Ok(b't') => TAB,
            Ok(b'n') => LF,
            Ok(b'f') => 12,
            Ok(b'r') => CR,
            Ok(b'u') => units.by_ref().take(4).fold(0, |number, digit| number << 4 | hex(digit)),
            _ => escaped,
        })
    })
}

/// oxc writes them in lower case.
fn hex(digit: u16) -> u16 {
    const LETTER: u16 = b'a' as u16;
    if digit < LETTER { digit - u16::from(b'0') } else { digit - LETTER + 10 }
}

/// Text in JSX without the spaces that React leaves out.
///
/// <https://github.com/babel/babel/blob/main/packages/babel-types/src/utils/react/cleanJSXElementLiteralChild.ts>
pub(super) fn shown_by_react(text: &[u16]) -> Vec<u16> {
    let lines = lines_of(text);
    let is_blank = |unit: &u16| matches!(*unit, TAB | SPACE);
    let last_with_text = lines.iter().rposition(|line| !line.iter().all(is_blank)).unwrap_or(0);
    let mut shown = Vec::new();
    for (at, &line) in lines.iter().enumerate() {
        let mut line = line;
        while at > 0 && line.first().is_some_and(is_blank) {
            line = &line[1..];
        }
        while at + 1 < lines.len() && line.last().is_some_and(is_blank) {
            line = &line[..line.len() - 1];
        }
        if line.is_empty() {
            continue;
        }
        shown.extend(line.iter().map(|&unit| if unit == TAB { SPACE } else { unit }));
        if at != last_with_text {
            shown.push(SPACE);
        }
    }
    shown
}

/// Without their line breaks: CRLF, LF or CR.
fn lines_of(text: &[u16]) -> Vec<&[u16]> {
    let mut lines: Vec<_> = text.split(|&unit| unit == LF).collect();
    let last = lines.len() - 1;
    for line in &mut lines[..last] {
        *line = line.strip_suffix(&[CR]).unwrap_or(line);
    }
    lines.into_iter().flat_map(|line| line.split(|&unit| unit == CR)).collect()
}
