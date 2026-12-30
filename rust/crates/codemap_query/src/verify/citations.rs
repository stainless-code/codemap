use indexmap::IndexMap;
use indexmap::map::IntoIter;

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

fn find_in(text: &str) -> impl Iterator<Item = &str> {
    let is_in_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let words = text.split(move |c| !is_in_word(c)).filter(|word| word.len() > START.len());
    words.filter_map(|word| {
        let found = &word[start_of_id(word)?..];
        // In Markdown, `_` around a text makes it italic, but not in code.
        let end = word.as_ptr() as usize - text.as_ptr() as usize + word.len();
        let is_code = text[end..].starts_with('`');
        let found = if is_code { found } else { found.trim_end_matches('_') };
        (is_signal_id(found) || looks_like_id(&found[START.len()..])).then_some(found)
    })
}

/// Not in the middle of a name, such as `my_sig_…`.
fn start_of_id(word: &str) -> Option<usize> {
    const SHORTEST: usize = 8;
    let bytes = word.as_bytes();
    let is_letter = |at: usize| bytes[at].is_ascii_alphanumeric();
    let last = word.len().checked_sub(START.len() + SHORTEST)?;
    (0..=last).find(|&at| {
        let is_part_of_name =
            at > 0 && (is_letter(at - 1) || at > 1 && bytes[at - 1] == b'_' && is_letter(at - 2));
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
    use super::*;

    fn found(text: &str) -> Vec<&str> {
        find_in(text).collect()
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
        let text = "sig_made_up sig_handler sig_ my_sig_00000000 asig_00000000 sig_secp256k1 \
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
