//! Files that have a name in them, as a word of its own.

use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use memchr::memmem;
use rayon::prelude::*;
use regex::Regex;

use crate::specifiers::unescape;

/// Whether every use of the name has to spell it. Nobody has to write `default`.
pub(crate) fn is_spelled_out(name: &str) -> bool {
    static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^#?[\p{ID_Start}$_][\p{ID_Continue}$]*$").expect("a valid pattern")
    });
    name != "default" && IDENTIFIER.is_match(name)
}

pub(crate) fn are_too_common(found: usize, all: usize) -> bool {
    found > 200 && found > all / 4
}

pub(crate) fn find(root: &Path, project: &[String], names: &[String]) -> Vec<String> {
    let finders: Vec<_> = names.iter().map(memmem::Finder::new).collect();
    let has_name = |text: &[u8]| finders.iter().any(|finder| has_word(text, finder));
    let mentions = |path: &&String| {
        // Nobody knows what is in a file that can't be read, so it counts.
        fs::read(root.join(path)).map_or(true, |text| {
            has_name(&text) || unescape(&text).is_some_and(|text| has_name(text.as_bytes()))
        })
    };
    project.par_iter().filter(mentions).cloned().collect()
}

fn has_word(text: &[u8], finder: &memmem::Finder) -> bool {
    let is_in_word = |byte: Option<&u8>| {
        byte.is_some_and(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$'))
    };
    finder.find_iter(text).any(|start| {
        let before = start.checked_sub(1).and_then(|before| text.get(before));
        !is_in_word(before) && !is_in_word(text.get(start + finder.needle().len()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_part_of_a_word_is_no_mention() {
        for (text, is_mention) in [
            ("get", true),
            ("a.get()", true),
            ("\"get\"", true),
            ("éget", true),
            ("gets", false),
            ("$get", false),
            ("_get get2", false),
            ("gets get", true),
            ("", false),
        ] {
            assert_eq!(
                has_word(text.as_bytes(), &memmem::Finder::new("get")),
                is_mention,
                "{text}"
            );
        }
    }

    #[test]
    fn some_names_are_not_in_the_text() {
        for name in ["a", "#a", "$", "_1", "naïve", "名前"] {
            assert!(is_spelled_out(name), "{name}");
        }
        for name in ["default", "", "a-b", "1a", "a b", "a.b"] {
            assert!(!is_spelled_out(name), "{name}");
        }
    }
}
