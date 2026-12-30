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
    if a.is_ascii() && b.is_ascii() {
        compare_ascii(a.as_bytes(), b.as_bytes())
    } else {
        Weights::of(a).cmp(&Weights::of(b))
    }
}

/// Answers sort thousands of paths, so this makes no lists.
fn compare_ascii(a: &[u8], b: &[u8]) -> Ordering {
    let same = a.iter().zip(b).take_while(|(a, b)| a == b).count();
    let mut left = a[same..].iter().filter(|c| letter_of(**c).is_some());
    let mut right = b[same..].iter().filter(|c| letter_of(**c).is_some());
    let mut by_case = Ordering::Equal;
    loop {
        match (left.next(), right.next()) {
            (Some(a), Some(b)) => {
                let by_letter = letter_of(*a).cmp(&letter_of(*b));
                if by_letter.is_ne() {
                    return by_letter;
                }
                by_case = by_case.then(a.is_ascii_uppercase().cmp(&b.is_ascii_uppercase()));
            }
            (None, None) => return by_case,
            (a, b) => return a.is_some().cmp(&b.is_some()),
        }
    }
}

/// Nothing for a control character, which counts as nothing.
fn letter_of(c: u8) -> Option<u32> {
    match c {
        b'0'..=b'9' => Some(DIGITS + u32::from(c)),
        b'a'..=b'z' | b'A'..=b'Z' => Some(LETTERS + u32::from(c.to_ascii_lowercase())),
        _ => SIGNS.bytes().position(|sign| sign == c).map(crate::count),
    }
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
            let letter = match u8::try_from(c).ok().filter(u8::is_ascii) {
                Some(c) => match letter_of(c) {
                    Some(letter) => letter,
                    None => continue,
                },
                None => OTHERS + c.to_lowercase().next().map_or(0, u32::from),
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
    fn the_short_way_for_ascii_gives_the_same() {
        let texts =
            ["", "a", "A", "aB", "Ab", "a\u{1}b", "\u{1}", "a/b.ts", "a/B.ts", "a-b", "a_b"];
        for a in texts {
            for b in texts {
                let long = Weights::of(a).cmp(&Weights::of(b));
                assert_eq!(locale_compare(a, b), long, "{a:?} {b:?}");
            }
        }
    }

    #[test]
    fn a_character_without_a_weight_counts_as_nothing() {
        assert_eq!(locale_compare("a\u{1}b", "ab"), Ordering::Equal);
        assert_eq!(locale_compare("e\u{301}", "é"), Ordering::Equal);
    }
}
