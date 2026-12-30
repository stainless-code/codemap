use std::cmp::Ordering;

use unicode_normalization::UnicodeNormalization;

/// Unicode's order for ASCII without letters and digits. What is missing counts
/// as nothing.
const SIGNS: &str = "\t\n\u{b}\u{c}\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
const DIGITS: u32 = 100;
const LETTERS: u32 = 200;
const OTHERS: u32 = 1000;

/// `a.localeCompare(b)` of JavaScript: `a`, `A`, `b`, and accents only decide
/// between texts that are the same without them. Exact for ASCII and for
/// letters with accents. Other letters follow by their code point.
pub fn locale_compare(a: &str, b: &str) -> Ordering {
    Weights::of(a).cmp(&Weights::of(b))
}

/// One level only counts if all before it are the same.
#[derive(Default, PartialEq, Eq, PartialOrd, Ord)]
struct Weights {
    letters: Vec<u32>,
    accents: Vec<u32>,
    is_upper: Vec<bool>,
}

impl Weights {
    fn of(text: &str) -> Self {
        let mut weights = Self::default();
        for c in text.nfd() {
            let is_accent = ('\u{300}'..='\u{36f}').contains(&c);
            let letter = match c {
                '0'..='9' => DIGITS + u32::from(c),
                'a'..='z' | 'A'..='Z' => LETTERS + u32::from(c.to_ascii_lowercase()),
                _ if c.is_ascii() => match SIGNS.find(c) {
                    Some(place) => crate::count(place),
                    None => continue,
                },
                _ => OTHERS + c.to_lowercase().next().map_or(0, u32::from),
            };
            if !is_accent {
                weights.letters.push(letter);
            }
            weights.accents.push(if is_accent { u32::from(c) } else { 0 });
            weights.is_upper.push(c.is_uppercase());
        }
        weights
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sorted by the TypeScript version, with Bun and with Node.
    #[test]
    fn sorts_like_javascript() {
        let sorted = [
            "",
            " a",
            "_a",
            "-a",
            "?",
            "../b",
            "./a",
            "./ext",
            "./ext-index",
            "./ext.js",
            "@/a",
            "@a/b",
            "/a",
            "#a",
            "~/a",
            "1",
            "10",
            "2",
            "a",
            "A",
            "a b",
            "a_b",
            "a-b",
            "a.b",
            "a@b",
            "a/b",
            "ab",
            "aB",
            "Ab",
            "áb",
            "ac",
            "e",
            "E",
            "é",
            "É",
            "ea",
            "éa",
            "eb",
            "z",
            "я",
        ];
        let mut shuffled = sorted;
        shuffled.reverse();
        shuffled.sort_by(|a, b| locale_compare(a, b));
        assert_eq!(shuffled, sorted);
    }

    #[test]
    fn a_character_without_a_weight_counts_as_nothing() {
        assert_eq!(locale_compare("a\u{1}b", "ab"), Ordering::Equal);
        assert_eq!(locale_compare("e\u{301}", "é"), Ordering::Equal);
    }
}
