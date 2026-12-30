//! Which place in a line an edit means. The preview of a diff asks the same
//! question, so both show and write the same.

use std::ops::Range;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Claim {
    /// Bytes of the line.
    pub place: Range<usize>,
    pub after: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    NotFound,
    /// Another edit changes the same text.
    Taken,
}

/// Takes the place of `before` for one edit. With a column, it is that place or
/// none; without one, it is the first that is free.
pub fn claim(
    line: &str,
    before: &str,
    after: &str,
    column: Option<u64>,
    claims: &mut Vec<Claim>,
) -> Result<(), Refused> {
    let mut starts = match column {
        Some(column) => {
            byte_at(line, column).filter(|&at| line[at..].starts_with(before)).into_iter().collect()
        }
        None => occurrences(line, before),
    }
    .into_iter()
    .map(|start| start..start + before.len())
    .peekable();
    if before.is_empty() || starts.peek().is_none() {
        return Err(Refused::NotFound);
    }
    let is_free = |place: &Range<usize>| claims.iter().all(|claim| !overlap(&claim.place, place));
    let place = starts.find(is_free).ok_or(Refused::Taken)?;
    claims.push(Claim { place, after: after.to_owned() });
    Ok(())
}

/// The byte at a column in UTF-16 units. Nothing in the middle of a character.
pub(crate) fn byte_at(line: &str, column: u64) -> Option<usize> {
    let mut left = column;
    for (at, c) in line.char_indices() {
        if left == 0 {
            return Some(at);
        }
        left = left.checked_sub(c.len_utf16() as u64)?;
    }
    (left == 0).then_some(line.len())
}

/// Where the text starts. Also those that overlap: `aba` is twice in `ababa`.
pub fn occurrences(line: &str, text: &str) -> Vec<usize> {
    line.char_indices().map(|(at, _)| at).filter(|&at| line[at..].starts_with(text)).collect()
}

const fn overlap(a: &Range<usize>, b: &Range<usize>) -> bool {
    a.start < b.end && b.start < a.end
}

#[cfg(test)]
mod tests {
    use super::*;

    fn place(
        line: &str,
        before: &str,
        column: Option<u64>,
        taken: &[(usize, usize)],
    ) -> Result<Range<usize>, Refused> {
        let mut claims: Vec<_> = taken
            .iter()
            .map(|(start, end)| Claim { place: *start..*end, after: String::new() })
            .collect();
        claim(line, before, "new", column, &mut claims)?;
        Ok(claims.split_off(taken.len()).remove(0).place)
    }

    #[test]
    fn takes_the_first_free_place() {
        assert_eq!(place("const foo = 1;", "foo", None, &[]), Ok(6..9));
        assert_eq!(place("const foo = foo();", "foo", None, &[(6, 9)]), Ok(12..15));
        assert_eq!(place("ababa", "aba", None, &[(0, 1)]), Ok(2..5));
    }

    #[test]
    fn a_column_means_one_place_only() {
        assert_eq!(place("a.fn() + b.fn();", "fn", Some(11), &[]), Ok(11..13));
        assert_eq!(place("a.fn() + b.fn();", "fn", Some(4), &[]), Err(Refused::NotFound));
        assert_eq!(place("baz(); bar();", "bar", Some(0), &[]), Err(Refused::NotFound));
        assert_eq!(place("a.fn() + b.fn();", "fn", Some(2), &[(2, 4)]), Err(Refused::Taken));
        assert_eq!(place("fn", "fn", Some(99), &[]), Err(Refused::NotFound));
    }

    #[test]
    fn columns_count_utf_16_units() {
        assert_eq!(place("'👍é', fn()", "fn", Some(7), &[]), Ok(10..12));
        assert_eq!(place("👍", "👍", Some(1), &[]), Err(Refused::NotFound));
    }

    #[test]
    fn says_why_there_is_no_place() {
        assert_eq!(place("const bar = 1;", "foo", None, &[]), Err(Refused::NotFound));
        assert_eq!(place("const foo = 1;", "", None, &[]), Err(Refused::NotFound));
        assert_eq!(place("const foo = 1;", "", Some(0), &[]), Err(Refused::NotFound));
        assert_eq!(place("const foo = 1;", "foo", None, &[(6, 9)]), Err(Refused::Taken));
        assert_eq!(place("foo", "oo", None, &[(0, 3)]), Err(Refused::Taken));
        assert_eq!(place("ababa", "aba", None, &[(0, 3)]), Err(Refused::Taken));
    }
}
