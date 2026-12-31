//! Members that a text names: `{{.Title}}` in a template of Go, `{{ order.total }}` in
//! one of Django or Jinja, and `MethodByName("Title")`. Nobody knows which type stands
//! before the dot.

use std::ops::Range;

use codemap_project::{Config, Refusal};
use codemap_text::has_go_ending;
use regex::Regex;

use crate::{LineCounter, names, read_texts};

/// The files and lines that may mean a method of Go, in order, for each of the names. Both
/// ways only find one with a capital letter.
pub fn find_methods_by_name(
    config: &Config,
    names: &[&str],
) -> Result<Vec<Vec<(String, u32)>>, Refusal> {
    let sought: Vec<&str> =
        names.iter().copied().filter(|name| name.starts_with(char::is_uppercase)).collect();
    let Some(words) = any_of(&sought) else { return Ok(vec![Vec::new(); names.len()]) };
    let member = pattern(&format!(r"\.({words})\b"));
    let by_name = pattern(&format!(r#"MethodByName\(\s*["`]({words})["`]"#));
    let found = read_texts(
        config,
        None,
        |path| !names::is_script(path),
        |text, path| {
            let is_code = has_go_ending(path);
            let texts =
                if is_code { quoted(text) } else { std::iter::once(0..text.len()).collect() };
            let mut found: Vec<(usize, &str)> = Vec::new();
            for part in texts {
                let hits = hits(&member, &text[part.clone()]);
                let hits =
                    hits.filter(|&(at, _)| is_in_template(&text[part.clone()], at, "{{", "}}"));
                found.extend(hits.map(|(at, name)| (part.start + at, name)));
            }
            if is_code {
                found.extend(hits(&by_name, text));
            }
            lines_of(text, path, found)
        },
    )?;
    Ok(by_name_of(names, &found))
}

/// The same for members of Python, in templates of Django, Jinja and the like.
pub fn find_in_templates(
    config: &Config,
    names: &[&str],
) -> Result<Vec<Vec<(String, u32)>>, Refusal> {
    const ENDINGS: [&str; 10] =
        ["html", "htm", "xhtml", "xml", "txt", "jinja", "jinja2", "j2", "tmpl", "tpl"];
    let Some(words) = any_of(names) else { return Ok(Vec::new()) };
    let member = pattern(&format!(r"\.({words})\b"));
    let is_template =
        |path: &str| path.rsplit_once('.').is_some_and(|(_, ending)| ENDINGS.contains(&ending));
    let found = read_texts(config, None, is_template, |text, path| {
        let hits = hits(&member, text).filter(|&(at, _)| {
            is_in_template(text, at, "{{", "}}") || is_in_template(text, at, "{%", "%}")
        });
        lines_of(text, path, hits.collect())
    })?;
    Ok(by_name_of(names, &found))
}

fn any_of(names: &[&str]) -> Option<String> {
    let words: Vec<String> = names.iter().map(|name| regex::escape(name)).collect();
    (!words.is_empty()).then(|| words.join("|"))
}

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("escaped names")
}

/// Where each one starts, and the name in it.
fn hits<'t>(pattern: &Regex, text: &'t str) -> impl Iterator<Item = (usize, &'t str)> {
    pattern
        .captures_iter(text)
        .filter_map(|hit| Some((hit.get_match().start(), hit.get(1)?.as_str())))
}

/// The name, the file and the line.
type Hit = (String, String, u32);

fn lines_of(text: &str, path: &str, mut found: Vec<(usize, &str)>) -> Vec<Hit> {
    found.sort_unstable();
    let mut counter = LineCounter { text, line: 1, start: 0 };
    let hits = found.into_iter();
    hits.map(|(at, name)| (name.to_owned(), path.to_owned(), counter.at(at))).collect()
}

/// Each line once.
fn by_name_of(names: &[&str], found: &[Hit]) -> Vec<Vec<(String, u32)>> {
    let places_of = |name: &&str| {
        let hits = found.iter().filter(|(found, ..)| found == name);
        let mut places: Vec<_> = hits.map(|(_, path, line)| (path.clone(), *line)).collect();
        places.dedup();
        places
    };
    names.iter().map(places_of).collect()
}

/// Behind an `open` that nothing has closed.
fn is_in_template(text: &str, at: usize, open: &str, close: &str) -> bool {
    let before = &text[..at];
    let opened = before.rfind(open);
    opened.is_some_and(|opened| before.rfind(close).is_none_or(|closed| closed < opened))
        && text[at..].contains(close)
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
        assert!(is_in_template("{{if .Title}}", 6, "{{", "}}"));
        assert!(!is_in_template("{{if}} .Title {{end}}", 7, "{{", "}}"));
    }
}
