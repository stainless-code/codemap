//! What JavaScript does its own way. The index of the TypeScript version was
//! written with it, so the same text has to give the same rows here.

use crate::count;

pub fn is_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

pub fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

pub fn trim(text: &str) -> &str {
    text.trim_matches(is_space)
}

pub fn trim_end(text: &str) -> &str {
    text.trim_end_matches(is_space)
}

/// The length of the spaces at the start, in bytes.
pub fn spaces(text: &str) -> usize {
    text.len() - text.trim_start_matches(is_space).len()
}

/// Columns count UTF-16 units, as in JavaScript.
pub fn utf16_len(text: &str) -> u32 {
    text.chars().map(|c| count(c.len_utf16())).sum()
}

pub fn number(value: f64) -> String {
    ryu_js::Buffer::new().format(value).to_owned()
}

/// Reads JSON the way `JSON.stringify` writes it: numbers are the point.
pub fn stringify(value: &serde_json::Value) -> String {
    use serde_json::Value;
    match value {
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.is_finite() => number(f),
            _ => "null".to_owned(),
        },
        Value::Array(items) => {
            let items: Vec<_> = items.iter().map(stringify).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(fields) => {
            let fields: Vec<_> = fields
                .iter()
                .map(|(key, value)| format!("{}:{}", Value::from(key.as_str()), stringify(value)))
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        other => other.to_string(),
    }
}

/// `text.slice(0, units)`. Half of a surrogate pair becomes U+FFFD, as in the index.
pub fn first_units(text: &str, units: u32) -> String {
    let mut kept = String::new();
    let mut left = units;
    for c in text.chars() {
        let width = count(c.len_utf16());
        if width > left {
            if left > 0 {
                kept.push(char::REPLACEMENT_CHARACTER);
            }
            break;
        }
        kept.push(c);
        left -= width;
    }
    kept
}
