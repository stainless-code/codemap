//! JSON as JavaScript reads it.

use std::cmp::Ordering;

use codemap_text::js;
use serde_json::{Map, Value};

pub(crate) type Object = Map<String, Value>;

/// Editors on Windows can put a byte order mark before it.
pub(crate) fn parse(text: &str) -> Option<Value> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut value = serde_json::from_str(text).ok()?;
    put_numbers_first(&mut value);
    Some(value)
}

pub(crate) fn parse_object(text: &str) -> Option<Object> {
    match parse(text)? {
        Value::Object(fields) => Some(fields),
        _ => None,
    }
}

/// An object in JavaScript lists keys such as `"1"` before all others.
fn put_numbers_first(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(put_numbers_first),
        Value::Object(fields) => {
            fields.values_mut().for_each(put_numbers_first);
            if fields.keys().any(|key| place_of(key).is_some()) {
                let mut entries: Vec<_> = std::mem::take(fields).into_iter().collect();
                entries.sort_by_key(|(key, _)| place_of(key).unwrap_or(u32::MAX));
                fields.extend(entries);
            }
        }
        _ => {}
    }
}

fn place_of(key: &str) -> Option<u32> {
    let is_number = key == "0" || (!key.starts_with(['0', '+']) && !key.is_empty());
    is_number.then(|| key.parse().ok()).flatten().filter(|place| *place != u32::MAX)
}

/// Every text in it, as far down as it goes.
pub(crate) fn texts(value: &Value) -> Vec<&str> {
    match value {
        Value::String(text) => vec![text],
        Value::Array(items) => items.iter().flat_map(texts).collect(),
        Value::Object(fields) => fields.values().flat_map(texts).collect(),
        _ => Vec::new(),
    }
}

/// Without the values that are no texts.
pub(crate) fn text_list(value: &Value) -> Option<Vec<String>> {
    let items = value.as_array()?;
    Some(items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

pub(crate) fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub(crate) fn quoted(text: &str) -> String {
    Value::from(text).to_string()
}

/// The order of `sort()`: by UTF-16 units.
pub(crate) fn compare(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// A tsconfig and `bun.lock` may have both.
pub(crate) fn without_comments_and_trailing_commas(text: &str) -> String {
    let clean = without_comments(text);
    let clean = &clean[js::spaces(&clean)..];
    let mut out = String::with_capacity(clean.len());
    let mut rest = clean;
    while let Some(at) = rest.find(['"', ',']) {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        if let Some(length) = string_length(rest) {
            out.push_str(&rest[..length]);
            rest = &rest[length..];
            continue;
        }
        if rest.starts_with(',') {
            let after = 1 + js::spaces(&rest[1..]);
            if rest[after..].starts_with(['}', ']']) {
                rest = &rest[after..];
                continue;
            }
        }
        out.push_str(&rest[..1]);
        rest = &rest[1..];
    }
    out.push_str(rest);
    out
}

fn string_length(text: &str) -> Option<usize> {
    let mut chars = text.char_indices();
    chars.next().filter(|(_, first)| *first == '"')?;
    while let Some((at, c)) = chars.next() {
        match c {
            '"' => return Some(at + 1),
            '\\' => {
                chars.next().filter(|(_, c)| !is_line_break(*c))?;
            }
            _ => {}
        }
    }
    None
}

pub(crate) fn is_line_break(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

fn without_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    let mut is_text = false;
    while let Some(c) = chars.next() {
        if is_text {
            out.push(c);
            match c {
                '\\' => out.extend(chars.next()),
                '"' => is_text = false,
                _ => {}
            }
            continue;
        }
        match (c, chars.peek()) {
            ('/', Some('/')) => {
                chars.by_ref().find(|c| *c == '\n');
                out.push('\n');
            }
            ('/', Some('*')) => {
                chars.next();
                while let Some(c) = chars.next() {
                    if c == '*' && chars.next_if_eq(&'/').is_some() {
                        break;
                    }
                }
            }
            _ => {
                is_text = c == '"';
                out.push(c);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_that_are_numbers_come_first() {
        let fields = parse_object(r#"{"b":1,"10":1,"2":1,"01":1,"a":1}"#).unwrap();
        assert_eq!(fields.keys().collect::<Vec<_>>(), ["2", "10", "b", "01", "a"]);
    }

    #[test]
    fn comments_and_trailing_commas_go_but_not_in_strings() {
        let text = "\u{feff}{ // one\n \"a\": \"//,}\", /* two */ \"b\": [1, 2, \n ], }";
        assert_eq!(
            parse(&without_comments_and_trailing_commas(text)),
            parse(r#"{"a":"//,}","b":[1,2]}"#)
        );
    }
}
