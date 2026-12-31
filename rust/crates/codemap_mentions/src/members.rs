//! Methods of Go that code finds by their name: `{{.Title}}` in a template, and
//! `MethodByName("Title")`. Nobody knows which type stands before the dot.

use std::ops::Range;

use codemap_project::{Config, Refusal};
use codemap_text::has_go_ending;
use regex::Regex;

use crate::{LineCounter, names, read_texts};

/// The files and lines that may mean a method of this name, in order. Both ways only
/// find one with a capital letter.
pub fn find_methods_by_name(config: &Config, name: &str) -> Result<Vec<(String, u32)>, Refusal> {
    if !name.starts_with(char::is_uppercase) {
        return Ok(Vec::new());
    }
    let word = regex::escape(name);
    let member = Regex::new(&format!(r"\.{word}\b")).expect("an escaped name");
    let by_name =
        Regex::new(&format!(r#"MethodByName\(\s*["`]{word}["`]"#)).expect("an escaped name");
    read_texts(
        config,
        None,
        |path| !names::is_script(path),
        |text, path| {
            let is_code = has_go_ending(path);
            let texts =
                if is_code { quoted(text) } else { std::iter::once(0..text.len()).collect() };
            let mut found: Vec<usize> = Vec::new();
            for part in texts {
                let hits = member.find_iter(&text[part.clone()]).map(|hit| hit.start());
                let hits = hits.filter(|&at| is_in_template(&text[part.clone()], at));
                found.extend(hits.map(|at| part.start + at));
            }
            if is_code {
                found.extend(by_name.find_iter(text).map(|hit| hit.start()));
            }
            found.sort_unstable();
            let mut counter = LineCounter { text, line: 1, start: 0 };
            let mut lines: Vec<u32> = found.into_iter().map(|at| counter.at(at)).collect();
            lines.dedup();
            lines.into_iter().map(|line| (path.to_owned(), line)).collect()
        },
    )
}

/// Behind a `{{` that nothing has closed.
fn is_in_template(text: &str, at: usize) -> bool {
    let before = &text[..at];
    let opened = before.rfind("{{");
    opened.is_some_and(|opened| before.rfind("}}").is_none_or(|closed| closed < opened))
        && text[at..].contains("}}")
}

/// The texts in quotes of a file in Go. Its code has `{{` as well: `[]Item{{Name: a.Title}}`.
fn quoted(source: &str) -> Vec<Range<usize>> {
    let bytes = source.as_bytes();
    let mut found = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        let rest = &source.as_bytes()[at..];
        let end_at =
            |end: Option<usize>, length: usize| end.map_or(bytes.len(), |end| at + end + length);
        at = match rest {
            [b'/', b'/', ..] => end_at(memchr::memchr(b'\n', rest), 1),
            [b'/', b'*', ..] => end_at(memchr::memmem::find(rest, b"*/"), 2),
            [b'`', inside @ ..] => {
                let end = end_at(memchr::memchr(b'`', inside), 2);
                found.push(at..end);
                end
            }
            [quote @ (b'"' | b'\''), ..] => {
                let mut end = 1;
                while end < rest.len() && rest[end] != *quote && rest[end] != b'\n' {
                    end += if rest[end] == b'\\' { 2 } else { 1 };
                }
                let end = (at + end + 1).min(bytes.len());
                found.push(at..end);
                end
            }
            _ => at + 1,
        };
    }
    found.retain(|part| source.is_char_boundary(part.start) && source.is_char_boundary(part.end));
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_texts_have_templates() {
        let source = "a := []T{{b.Title}} // `\nc := `{{.A}}\n` /* \" */ + \"x\\\"{{.B}}\" + '\"'";
        let found: Vec<_> = quoted(source).into_iter().map(|part| &source[part]).collect();
        assert_eq!(found, ["`{{.A}}\n`", "\"x\\\"{{.B}}\"", "'\"'"]);
        assert!(is_in_template("{{if .Title}}", 6));
        assert!(!is_in_template("{{if}} .Title {{end}}", 7));
    }
}
