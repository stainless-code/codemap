use std::iter;

use indexmap::IndexMap;
use indexmap::map::IntoIter;
use rustc_hash::FxHashMap;

const START: &str = "sig_";
const HEX: usize = 32;

/// Names of rows, and where each is cited.
#[derive(Debug, Default)]
pub struct Citations(IndexMap<String, Vec<String>>);

impl Citations {
    pub fn add(&mut self, signal_id: &str, source: &str) {
        let sources = self.0.entry(signal_id.to_owned()).or_default();
        if sources.last().is_none_or(|last| last != source)
            && !sources.iter().any(|known| known == source)
        {
            sources.push(source.to_owned());
        }
    }

    /// Adds those in a text, also broken ones. Someone who cites a row with a
    /// letter too few has to hear about it.
    pub fn scan(&mut self, text: &str, source: &str) {
        for signal_id in find_in(text) {
            self.add(signal_id, source);
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl IntoIterator for Citations {
    type IntoIter = IntoIter<String, Vec<String>>;
    type Item = (String, Vec<String>);

    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}

pub fn is_signal_id(text: &str) -> bool {
    text.strip_prefix(START).is_some_and(|hex| {
        hex.len() == HEX && hex.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn find_in(text: &str) -> Vec<&str> {
    paragraphs(text).flat_map(in_paragraph).collect()
}

/// In Markdown, `_` around a text makes it italic, but not across an empty line.
fn paragraphs(text: &str) -> impl Iterator<Item = &str> {
    let mut rest = Some(text);
    iter::from_fn(move || {
        let all = rest?;
        let mut empty_from = None;
        for (at, c) in all.char_indices() {
            let is_end = c == '\r' || c == '\n' && !all[..at].ends_with('\r');
            match empty_from {
                Some(from) if is_end => {
                    rest = Some(&all[at..]);
                    return Some(&all[..from]);
                }
                _ if is_end => empty_from = Some(at),
                _ if !c.is_whitespace() => empty_from = None,
                _ => {}
            }
        }
        rest = None;
        Some(all)
    })
}

fn in_paragraph(text: &str) -> Vec<&str> {
    let mut found = Vec::new();
    let mut open = 0;
    let mut ticks = Ticks::of(text);
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        let (part, after) = match first {
            '\\' => rest.split_at(1 + rest[1..].chars().next().map_or(0, char::len_utf8)),
            '`' => {
                let count = rest.len() - rest.trim_start_matches('`').len();
                let end = ticks.end_of_code(text.len() - rest.len(), count);
                let (code, _) = rest.split_at(end.unwrap_or(0));
                found.extend(code.split(|c| !is_in_word(c)).filter_map(id_in));
                rest.split_at(end.unwrap_or(count))
            }
            _ => {
                let start = rest.len() - rest.trim_start_matches(is_in_word).len();
                rest.split_at(if start == 0 { first.len_utf8() } else { start })
            }
        };
        if first != '`' && first != '\\' && is_in_word(first) {
            let is_before_text = after.starts_with(|c: char| !c.is_whitespace());
            let is_line = part.bytes().all(|byte| byte == b'_');
            if !is_line || is_before_text {
                open += part.len() - part.trim_start_matches('_').len();
            }
            let at_end = part.len() - part.trim_end_matches('_').len();
            let closing = if is_line && is_before_text { 0 } else { at_end.min(open) };
            open -= closing;
            found.extend(id_in(&part[..part.len() - closing]));
        }
        rest = after;
    }
    found
}

fn is_in_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// Where backticks are, by how many stand together. The first comes last.
struct Ticks(FxHashMap<usize, Vec<usize>>);

impl Ticks {
    fn of(text: &str) -> Self {
        let mut places: FxHashMap<usize, Vec<usize>> = FxHashMap::default();
        let mut end = text.len();
        while let Some(last) = text[..end].rfind('`') {
            end = text[..last].trim_end_matches('`').len();
            places.entry(last + 1 - end).or_default().push(end);
        }
        Self(places)
    }

    /// Code goes on to as many backticks as it starts with.
    fn end_of_code(&mut self, start: usize, count: usize) -> Option<usize> {
        let places = self.0.get_mut(&count)?;
        while places.pop_if(|place| *place <= start).is_some() {}
        places.last().map(|end| end + count - start)
    }
}

fn id_in(word: &str) -> Option<&str> {
    let found = &word[start_of_id(word)?..];
    (is_signal_id(found) || looks_like_id(&found[START.len()..])).then_some(found)
}

/// Not in the middle of a name, such as `my_sig_…`.
fn start_of_id(word: &str) -> Option<usize> {
    const SHORTEST: usize = 8;
    let last = word.len().checked_sub(START.len() + SHORTEST)?;
    let mut is_after_name = false;
    (0..=last).find(|&at| {
        let is_part_of_name = is_after_name;
        is_after_name |= word.as_bytes()[at] != b'_';
        !is_part_of_name && word[at..at + START.len()].eq_ignore_ascii_case(START)
    })
}

/// `sig_handler` and `sig_ed25519` are only names.
fn looks_like_id(rest: &str) -> bool {
    let hex = rest.bytes().filter(u8::is_ascii_hexdigit).count();
    if hex == rest.len() { hex >= 8 } else { rest.len() >= 16 && hex * 10 >= rest.len() * 9 }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;

    fn found(text: &str) -> Vec<&str> {
        find_in(text)
    }

    fn id(digit: &str, times: usize) -> String {
        format!("sig_{}", digit.repeat(times))
    }

    #[test]
    fn finds_ids_in_a_text() {
        let (valid, short) = (id("a", 32), id("a", 31));
        for (text, expected) in [
            (format!("Dead [codemap:{valid}] – see `{short}`."), vec![&*valid, &*short]),
            (format!("_see {valid}_, __{valid}__"), vec![&valid, &valid]),
            (format!("`{short}_`"), vec![&*format!("{short}_")]),
        ] {
            assert_eq!(found(&text), expected, "{text}");
        }
    }

    #[test]
    fn an_underscore_too_many_is_part_of_the_id() {
        let id = id("a", 32);
        let wrong = format!("{id}_");
        for text in [
            format!("Found {id}_ here"),
            format!("`x` {id}_"),
            format!("snake_case and {id}_"),
            format!("_a_ and {id}_"),
            format!("_a\n\n{id}_"),
            format!("_a\r\r{id}_"),
            format!("_a\r\n \r\n{id}_"),
            format!("\\_a {id}_"),
            format!("_note \\``x {id}_` end"),
            format!("_a `{id}_` b_"),
            format!("_a ``{id}_ ` `` b_"),
        ] {
            assert_eq!(found(&text), [&wrong], "{text}");
        }
        for text in [
            format!("_a\n{id}_"),
            format!("_a\r\n{id}_"),
            format!("__a `b` {id}__"),
            format!("_a ` {id}_"),
            format!("___{id}___"),
        ] {
            assert_eq!(found(&text), [&id], "{text}");
        }
    }

    #[test]
    fn a_long_text_takes_no_longer_for_each_letter() {
        let ticks: String = (1..600).map(|count| "`".repeat(count) + " ").collect();
        for part in ["_", "`", "``` ` ", "_a ", "sig_", "a_", "\r", " \n", "\\`", &ticks] {
            let text = part.repeat(400_000 / part.len());
            let started = Instant::now();
            find_in(&text);
            assert!(started.elapsed() < Duration::from_secs(2), "{:?}", &part[..part.len().min(6)]);
        }
    }

    #[test]
    fn finds_broken_ids() {
        for broken in [
            &*id("0", 16),
            &id("a", 33),
            &id("A", 32),
            &id("0", 80),
            "sig_0123456789abcdef0123456789abcdeg",
            "sig_deadbeef",
            "sig_0123456789abcde_0123456789abcdef",
            "SIG_0123456789ABCDEF0123456789ABCDEF",
        ] {
            assert!(!is_signal_id(broken), "{broken}");
            assert_eq!(found(&format!("See {broken} there")), [broken]);
        }
    }

    #[test]
    fn leaves_names_alone() {
        let text = "sig_made_up sig_handler sig_ my_sig_00000000 my__sig_00000000 asig_00000000 sig_secp256k1 \
                    sig_ed25519 sig_decode_base64_and_feed_cache_data SIG_BLOCK sig_dead";
        assert_eq!(found(text), [""; 0]);
    }

    #[test]
    fn names_each_source_once() {
        let id = id("a", 32);
        let mut citations = Citations::default();
        citations.add(&id, "--cite");
        citations.scan(&format!("{id} {id}"), "a.md");
        citations.add(&id, "--cite");
        let all: Vec<_> = citations.into_iter().collect();
        assert_eq!(all, [(id, vec!["--cite".to_owned(), "a.md".to_owned()])]);
    }
}
