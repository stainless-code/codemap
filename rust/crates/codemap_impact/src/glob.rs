//! Patterns as `GLOB` in SQLite reads them. A `*` also takes a `/`.

pub(crate) fn matches(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let text: Vec<char> = text.chars().collect();
    let (mut at, mut from) = (0, 0);
    // Where the last `*` stands, and how far it reached.
    let mut star: Option<(usize, usize)> = None;
    loop {
        if at < pattern.len() && pattern[at] == '*' {
            star = Some((at, from));
            at += 1;
            continue;
        }
        if from == text.len() {
            return pattern[at..].iter().all(|c| *c == '*');
        }
        if let Some(length) = matching_part(&pattern[at..], text[from]) {
            at += length;
            from += 1;
        } else if let Some((place, reached)) = star {
            star = Some((place, reached + 1));
            (at, from) = (place + 1, reached + 1);
        } else {
            return false;
        }
    }
}

/// The length of the part at the start of `pattern` that takes `c`.
fn matching_part(pattern: &[char], c: char) -> Option<usize> {
    match pattern.first()? {
        '?' => Some(1),
        '[' => match class_end(pattern) {
            Some(end) => is_in_class(&pattern[1..end], c).then_some(end + 1),
            None => (c == '[').then_some(1),
        },
        first => (*first == c).then_some(1),
    }
}

/// The `]` that closes the class. One at its start belongs to it.
fn class_end(pattern: &[char]) -> Option<usize> {
    let start = if pattern.get(1) == Some(&'^') { 2 } else { 1 };
    let start = if pattern.get(start) == Some(&']') { start + 1 } else { start };
    pattern[start.min(pattern.len())..].iter().position(|c| *c == ']').map(|end| start + end)
}

fn is_in_class(class: &[char], c: char) -> bool {
    let (is_negated, mut rest) = match class.split_first() {
        Some(('^', rest)) => (true, rest),
        _ => (false, class),
    };
    let mut is_in = false;
    while let Some(first) = rest.first() {
        if rest.len() > 2 && rest[1] == '-' {
            is_in |= (*first..=rest[2]).contains(&c);
            rest = &rest[3..];
        } else {
            is_in |= *first == c;
            rest = &rest[1..];
        }
    }
    is_in != is_negated
}

#[cfg(test)]
mod tests {
    use rusqlite::Connection;

    use super::*;

    #[test]
    fn a_pattern_matches_like_in_sqlite() {
        let db = Connection::open_in_memory().unwrap();
        let patterns =
            ["*", "a*c", "a?c", "*.test.ts", "[a-c]b", "[^a]*", "[]a]", "a[b-]c", "**/x", "", "a*"];
        let texts = ["", "abc", "a/b/c", "x.test.ts", "bb", "b", "]", "a-c", "x", "a/x", "ä"];
        for pattern in patterns {
            for text in texts {
                let is: bool =
                    db.query_row("SELECT ? GLOB ?", [text, pattern], |row| row.get(0)).unwrap();
                assert_eq!(matches(pattern, text), is, "{text} GLOB {pattern}");
            }
        }
    }
}
