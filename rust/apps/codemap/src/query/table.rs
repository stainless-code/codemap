//! Draws rows as `console.table` of Node does.

use std::env;
use std::fmt::Write;
use std::io::{self, IsTerminal};

use codemap_db::rusqlite::types::Value;
use unicode_width::UnicodeWidthStr;

use super::rows::number;

const LONGEST_TEXT: usize = 10_000;
const MOST_BYTES: usize = 50;

struct Cell {
    text: String,
    /// The number of a colour in a terminal, and the one that ends it.
    color: Option<(u8, u8)>,
}

pub(super) fn draw(names: &[&str], rows: &[Vec<&Value>]) -> String {
    let has_colors = io::stdout().is_terminal()
        && env::var_os("NO_COLOR").is_none()
        && env::var_os("TERM").is_none_or(|terminal| terminal != "dumb");
    draw_with(names, rows, has_colors)
}

fn draw_with(names: &[&str], rows: &[Vec<&Value>], has_colors: bool) -> String {
    let plain = |text: String| Cell { text, color: None };
    let mut lines = vec![vec![plain("(index)".to_owned())]];
    lines[0].extend(names.iter().map(|name| plain((*name).to_owned())));
    for (index, row) in rows.iter().enumerate() {
        let mut line = vec![plain(index.to_string())];
        line.extend(row.iter().map(|value| cell(value)));
        lines.push(line);
    }
    let widths: Vec<usize> = (0..=names.len())
        .map(|column| lines.iter().map(|line| line[column].text.width()).max().unwrap_or(0) + 2)
        .collect();
    let ruler = |start: &str, middle: &str, end: &str| {
        let parts: Vec<String> = widths.iter().map(|width| "─".repeat(*width)).collect();
        format!("{start}{}{end}\n", parts.join(middle))
    };
    let mut table = ruler("┌", "┬", "┐");
    for (index, line) in lines.iter().enumerate() {
        for (Cell { text, color }, width) in line.iter().zip(&widths) {
            let space = " ".repeat(width - text.width() - 1);
            match color.filter(|_| has_colors) {
                Some((start, end)) => {
                    write!(table, "│ \x1b[{start}m{text}\x1b[{end}m{space}")
                }
                None => write!(table, "│ {text}{space}"),
            }
            .expect("a text takes everything");
        }
        table.push_str("│\n");
        if index == 0 {
            table.push_str(&ruler("├", "┼", "┤"));
        }
    }
    table.push_str(ruler("└", "┴", "┘").trim_ascii_end());
    table
}

fn cell(value: &Value) -> Cell {
    let (text, color) = match value {
        Value::Null => ("null".to_owned(), Some((1, 22))),
        Value::Integer(_) => (number(value.into()).expect("it is a number"), Some((33, 39))),
        Value::Real(real) => {
            let text = if *real == 0.0 && real.is_sign_negative() {
                "-0".to_owned()
            } else if real.is_infinite() {
                if *real > 0.0 { "Infinity" } else { "-Infinity" }.to_owned()
            } else {
                number(value.into()).expect("it is a number")
            };
            (text, Some((33, 39)))
        }
        Value::Text(text) => (quoted(text), Some((32, 39))),
        Value::Blob(bytes) => (buffer(bytes), None),
    };
    Cell { text, color }
}

fn buffer(bytes: &[u8]) -> String {
    let mut text = "<Buffer".to_owned();
    for byte in bytes.iter().take(MOST_BYTES) {
        write!(text, " {byte:02x}").expect("a text takes everything");
    }
    if let Some(more) = bytes.len().checked_sub(MOST_BYTES).filter(|more| *more > 0) {
        let end = if more == 1 { "" } else { "s" };
        write!(text, " ... {more} more byte{end}").expect("a text takes everything");
    }
    text.push('>');
    text
}

fn quoted(text: &str) -> String {
    let length = text.encode_utf16().count();
    let (shown, more) = if length > LONGEST_TEXT {
        let mut left = LONGEST_TEXT;
        let end = text
            .char_indices()
            .find(|(_, c)| {
                let fits = c.len_utf16() <= left;
                left = left.saturating_sub(c.len_utf16());
                !fits
            })
            .map_or(text.len(), |(at, _)| at);
        let more = length - LONGEST_TEXT;
        let end_of_word = if more == 1 { "" } else { "s" };
        (&text[..end], format!("... {more} more character{end_of_word}"))
    } else {
        (text, String::new())
    };
    let can_quote = |quote: &char| match quote {
        '`' => !shown.contains('`') && !shown.contains("${"),
        quote => !shown.contains(*quote),
    };
    let quote = ['\'', '"', '`'].into_iter().find(can_quote).unwrap_or('\'');
    let mut result = String::from(quote);
    for c in shown.chars() {
        match c {
            '\u{8}' => result.push_str("\\b"),
            '\t' => result.push_str("\\t"),
            '\n' => result.push_str("\\n"),
            '\u{c}' => result.push_str("\\f"),
            '\r' => result.push_str("\\r"),
            '\\' => result.push_str("\\\\"),
            c if c == quote => result.extend(['\\', c]),
            c if c.is_control() => {
                write!(result, "\\x{:02X}", u32::from(c)).expect("a text takes everything");
            }
            c => result.push(c),
        }
    }
    result.push(quote);
    result + &more
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Printed by Node 24.
    const TABLE: &str = r#"┌─────────┬────────────────┬─────────────────┐
│ (index) │ a              │ b               │
├─────────┼────────────────┼─────────────────┤
│ 0       │ 1              │ 'x'             │
│ 1       │ null           │ "it's"          │
│ 2       │ 1.5            │ `a\nb\t"q" 's'` │
│ 3       │ -0             │ '日本語 é 👍'   │
│ 4       │ 1e+21          │ '\x07\x7F\\`'   │
│ 5       │ <Buffer 68 69> │ ''              │
└─────────┴────────────────┴─────────────────┘"#;

    #[test]
    fn draws_what_node_draws() {
        let text = |text: &str| Value::Text(text.to_owned());
        let rows = [
            [Value::Integer(1), text("x")],
            [Value::Null, text("it's")],
            [Value::Real(1.5), text("a\nb\t\"q\" 's'")],
            [Value::Real(-0.0), text("日本語 é 👍")],
            [Value::Real(1e21), text("\u{7}\u{7f}\\`")],
            [Value::Blob(b"hi".to_vec()), text("")],
        ];
        let rows: Vec<Vec<&Value>> = rows.iter().map(|row| row.iter().collect()).collect();
        assert_eq!(draw_with(&["a", "b"], &rows, false), TABLE);
    }
}
