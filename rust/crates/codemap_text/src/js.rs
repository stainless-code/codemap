//! What JavaScript does its own way. The index of the TypeScript version was
//! written with it, so the same text has to give the same rows here.

use std::cmp::Ordering;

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

/// The order of `<` and of `sort()`: by UTF-16 units, not by bytes.
pub fn compare(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// Columns count UTF-16 units, as in JavaScript.
pub fn utf16_len(text: &str) -> u32 {
    text.chars().map(|c| count(c.len_utf16())).sum()
}

pub fn number(value: f64) -> String {
    ryu_js::Buffer::new().format(value).to_owned()
}

/// `12,345`
pub fn with_commas(count: usize) -> String {
    let digits = count.to_string();
    let mut text = String::new();
    for (at, digit) in digits.chars().enumerate() {
        if at > 0 && (digits.len() - at) % 3 == 0 {
            text.push(',');
        }
        text.push(digit);
    }
    text
}

/// `Number(text)`, or nothing for `NaN`.
pub fn to_number(text: &str) -> Option<f64> {
    let text = trim(text);
    if text.is_empty() {
        return Some(0.0);
    }
    for (prefix, base) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        let start = text.get(..2).filter(|start| start.eq_ignore_ascii_case(prefix));
        if start.is_some() {
            let digits = text[2..].chars().map(|c| c.to_digit(base));
            let digits: Option<Vec<u32>> = digits.collect();
            let sum = |sum, digit| f64::mul_add(sum, f64::from(base), f64::from(digit));
            return digits.filter(|all| !all.is_empty()).map(|all| all.into_iter().fold(0.0, sum));
        }
    }
    match text.strip_prefix(['+', '-']).unwrap_or(text) {
        "Infinity" => Some(if text.starts_with('-') { f64::NEG_INFINITY } else { f64::INFINITY }),
        digits if digits.starts_with(|c: char| c.is_ascii_digit() || c == '.') => text.parse().ok(),
        _ => None,
    }
}

/// `1,234`
pub fn number_with_commas(number: usize) -> String {
    let digits = number.to_string();
    let mut text = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            text.push(',');
        }
        text.push(digit);
    }
    text
}

/// `1 file`, `1,234 files`
pub fn counted(amount: usize, one: &str) -> String {
    let ending = if amount == 1 { "" } else { "s" };
    format!("{} {one}{ending}", number_with_commas(amount))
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

/// `encodeURIComponent`
pub fn encode_uri_component(text: &str) -> String {
    use std::fmt::Write;
    let mut encoded = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "%{byte:02X}").expect("a text takes everything");
        }
    }
    encoded
}

/// `JSON.stringify(value, null, 2)`
pub fn stringify_pretty(value: &serde_json::Value) -> String {
    let mut text = String::new();
    write_pretty(value, 1, &mut text);
    text
}

fn write_pretty(value: &serde_json::Value, depth: usize, text: &mut String) {
    use serde_json::Value;
    let line = |depth: usize, text: &mut String| {
        text.push('\n');
        text.extend(std::iter::repeat_n("  ", depth));
    };
    match value {
        Value::Array(items) if !items.is_empty() => {
            for (index, item) in items.iter().enumerate() {
                text.push(if index == 0 { '[' } else { ',' });
                line(depth, text);
                write_pretty(item, depth + 1, text);
            }
            line(depth - 1, text);
            text.push(']');
        }
        Value::Object(fields) if !fields.is_empty() => {
            for (index, (key, value)) in fields.iter().enumerate() {
                text.push(if index == 0 { '{' } else { ',' });
                line(depth, text);
                text.push_str(&Value::from(key.as_str()).to_string());
                text.push_str(": ");
                write_pretty(value, depth + 1, text);
            }
            line(depth - 1, text);
            text.push('}');
        }
        value => text.push_str(&stringify(value)),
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

/// Where a column is in a text, in bytes. The middle of a character counts as
/// its start, and what is behind the end as the end.
pub fn byte_at(text: &str, units: u32) -> usize {
    let mut left = units;
    for (at, c) in text.char_indices() {
        let width = count(c.len_utf16());
        if width > left {
            return at;
        }
        left -= width;
    }
    text.len()
}

const DAY: i64 = 86_400_000;

/// `toISOString()` of a date, from milliseconds since 1970.
pub fn iso_time(milliseconds: i64) -> String {
    let (days, time) = (milliseconds.div_euclid(DAY), milliseconds.rem_euclid(DAY));
    // http://howardhinnant.github.io/date_algorithms.html#civil_from_days
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let shifted_month = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * shifted_month + 2) / 5 + 1;
    let month = if shifted_month < 10 { shifted_month + 3 } else { shifted_month - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let (hours, minutes) = (time / 3_600_000, time / 60_000 % 60);
    let (seconds, rest) = (time / 1000 % 60, time % 1000);
    let year = match year {
        0..=9999 => format!("{year:04}"),
        _ => format!("{year:+07}"),
    };
    format!("{year}-{month:02}-{day:02}T{hours:02}:{minutes:02}:{seconds:02}.{rest:03}Z")
}

/// `Date.parse()` of what [`iso_time`] writes.
pub fn milliseconds(iso_time: &str) -> Option<i64> {
    let (date, time) = iso_time.strip_suffix('Z')?.split_once('T')?;
    let numbers = |text: &str, sign: char| -> Option<Vec<i64>> {
        text.split(sign).map(|part| part.parse().ok()).collect()
    };
    let [year, month, day] = numbers(date, '-')?[..] else { return None };
    let (clock, rest) = time.split_once('.')?;
    let [hours, minutes, seconds] = numbers(clock, ':')?[..] else { return None };
    // http://howardhinnant.github.io/date_algorithms.html#days_from_civil
    let year = year - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let shifted_month = (month + 9) % 12;
    let day_of_year = (153 * shifted_month + 2) / 5 + day - 1;
    let year_of_era = year.rem_euclid(400);
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    let seconds = (hours * 60 + minutes) * 60 + seconds;
    Some(days * DAY + seconds * 1000 + rest.parse::<i64>().ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_dates_like_javascript() {
        for (milliseconds, text) in [
            (0, "1970-01-01T00:00:00.000Z"),
            (1_798_623_227_816, "2026-12-30T09:33:47.816Z"),
            (951_782_400_000, "2000-02-29T00:00:00.000Z"),
            (-1, "1969-12-31T23:59:59.999Z"),
            (253_402_300_800_000, "+010000-01-01T00:00:00.000Z"),
        ] {
            assert_eq!(iso_time(milliseconds), text);
            assert_eq!(super::milliseconds(text), Some(milliseconds), "{text}");
        }
    }

    #[test]
    fn reads_numbers_as_javascript_does() {
        for (text, number) in
            [("", 0.0), (" 12 ", 12.0), ("-1.5e2", -150.0), (".5", 0.5), ("0xfF", 255.0)]
        {
            assert_eq!(to_number(text), Some(number), "{text}");
        }
        assert_eq!(to_number("-Infinity"), Some(f64::NEG_INFINITY));
        for text in ["1a", "nan", "inf", "infinity", "0x", "1 2", "+", "--1"] {
            assert_eq!(to_number(text), None, "{text}");
        }
    }

    #[test]
    fn writes_json_on_several_lines() {
        let value = serde_json::json!({ "a": [1.0, []], "b": {}, "c": { "d": "\"" } });
        let expected = "{\n  \"a\": [\n    1,\n    []\n  ],\n  \"b\": {},\n  \"c\": {\n    \"d\": \"\\\"\"\n  }\n}";
        assert_eq!(stringify_pretty(&value), expected);
    }
}
