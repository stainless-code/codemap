//! Changes to the text of one file.

use std::ops::Range;

use codemap_js::Lines;
use codemap_js::oxc::span::Span;
use codemap_text::count;

use super::pieces::with_empty_lines;
use crate::apply::with_edits;
use crate::line_edits::Claim;

#[derive(Clone, Debug, Default)]
pub(super) struct Edits(Vec<Claim>);

impl Edits {
    pub(super) fn replace(&mut self, place: Range<usize>, after: impl Into<String>) {
        self.0.push(Claim { place, after: after.into() });
    }

    pub(super) fn insert(&mut self, at: usize, text: impl Into<String>) {
        self.replace(at..at, text);
    }

    /// Two names of one statement need the same text in front of it.
    pub(super) fn insert_once(&mut self, at: usize, text: &str) {
        if !self.0.iter().any(|claim| claim.place == (at..at) && claim.after == text) {
            self.insert(at, text);
        }
    }

    pub(super) fn remove(&mut self, place: Range<usize>) {
        self.replace(place, "");
    }

    /// Where whole lines go, no gap stays behind.
    pub(super) fn close_gaps(&mut self, text: &str) {
        let is_line_start = |at: usize| at == 0 || at == text.len() || text[..at].ends_with('\n');
        let (mut gone, rest): (Vec<Claim>, Vec<Claim>) = self.0.drain(..).partition(|claim| {
            claim.after.is_empty()
                && !claim.place.is_empty()
                && is_line_start(claim.place.start)
                && is_line_start(claim.place.end)
        });
        gone.sort_by_key(|claim| claim.place.start);
        let is_new_text_in = |place: &Range<usize>| {
            rest.iter().any(|it| it.place.start <= place.end && place.start <= it.place.end)
        };
        // Two gaps that grow together can take one more empty line along.
        loop {
            let before = gone.clone();
            for claim in gone.iter_mut().filter(|claim| !is_new_text_in(&claim.place)) {
                let wider = with_empty_lines(text, claim.place.clone());
                let is_inside =
                    |it: &Claim| wider.start < it.place.end && it.place.start < wider.end;
                if !rest.iter().any(is_inside) {
                    claim.place = wider;
                }
            }
            gone.dedup_by(|next, claim| {
                let is_one = next.place.start <= claim.place.end
                    && !is_new_text_in(&(claim.place.end..claim.place.end));
                if is_one {
                    claim.place.end = claim.place.end.max(next.place.end);
                }
                is_one
            });
            if gone == before {
                break;
            }
        }
        self.0 = rest;
        self.0.append(&mut gone);
    }

    /// Two gaps that overlap are one.
    pub(super) fn merge_gaps(&mut self) {
        let (mut gone, rest): (Vec<Claim>, Vec<Claim>) =
            self.0.drain(..).partition(|claim| claim.after.is_empty() && !claim.place.is_empty());
        gone.sort_by_key(|claim| claim.place.start);
        gone.dedup_by(|next, claim| {
            let is_one = next.place.start < claim.place.end;
            if is_one {
                claim.place.end = claim.place.end.max(next.place.end);
            }
            is_one
        });
        self.0 = rest;
        self.0.append(&mut gone);
    }

    pub(super) const fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The text at `place` with the changes that are in it.
    pub(super) fn text_at(&self, text: &str, place: Range<usize>) -> String {
        let is_inside =
            |claim: &&Claim| place.start <= claim.place.start && claim.place.end <= place.end;
        let mut claims: Vec<Claim> = self.0.iter().filter(is_inside).cloned().collect();
        claims.sort_by_key(|claim| (claim.place.start, claim.place.end));
        for claim in &mut claims {
            claim.place = claim.place.start - place.start..claim.place.end - place.start;
        }
        with_edits(&text[place], &claims)
    }

    /// The same changes in a text that has these lines at other bytes.
    pub(super) fn moved_to(&self, own: &Lines, own_text: &str, lines: &Lines, text: &str) -> Self {
        let there = |at: usize| {
            let place = own.position(count(at.min(own_text.len())));
            lines.offset(text, place.line, place.column).map_or(text.len(), |at| at as usize)
        };
        let claims = self.0.iter().map(|claim| Claim {
            place: there(claim.place.start)..there(claim.place.end),
            after: claim.after.clone(),
        });
        Self(claims.collect())
    }

    /// Where the text at `at` is after the changes.
    pub(super) fn new_place(&self, at: usize) -> usize {
        let before = self.0.iter().filter(|claim| claim.place.start < at);
        let (gone, new) = before.fold((0, 0), |(gone, new), claim| {
            (gone + claim.place.end.min(at) - claim.place.start, new + claim.after.len())
        });
        at - gone + new
    }

    pub(super) fn text(&self, text: &str) -> String {
        self.text_at(text, 0..text.len())
    }
}

pub(super) const fn range(span: Span) -> Range<usize> {
    span.start as usize..span.end as usize
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Takes the lines away that start with `-`.
    fn without(lines: &[&str]) -> String {
        let text = lines.join("\n") + "\n";
        let mut edits = Edits::default();
        let mut start = 0;
        for line in text.split_inclusive('\n') {
            if line.starts_with('-') {
                edits.remove(start..start + line.len());
            }
            start += line.len();
        }
        edits.close_gaps(&text);
        edits.text(&text)
    }

    #[test]
    fn new_text_behind_a_gap_comes_up_to_it() {
        let text = "a\n\nb\n";
        let mut edits = Edits::default();
        edits.remove(0..2);
        edits.insert(3, "new\n\n");
        edits.close_gaps(text);
        assert_eq!(edits.text(text), "new\n\nb\n");
    }

    #[test]
    fn new_text_between_two_gaps_stays() {
        let text = "a\nb\n\nc\n";
        let mut edits = Edits::default();
        edits.remove(0..2);
        edits.insert(2, "new\n");
        edits.remove(2..4);
        edits.remove(5..7);
        edits.close_gaps(text);
        assert_eq!(edits.text(text), "new\n");
    }

    #[test]
    fn one_empty_line_is_left_where_there_were_two() {
        for (before, after) in [
            (&["a", "", "-b", "", "c"][..], "a\n\nc\n"),
            (&["a", "-b", "", "c"], "a\n\nc\n"),
            (&["a", "", "-b", "c"], "a\n\nc\n"),
            (&["-a", "", "b"], "b\n"),
            (&["-a", "-b", "", "", "c"], "c\n"),
            (&["a", "", "-b"], "a\n"),
            (&["a", "-b", "", "-c", "", "d"], "a\n\nd\n"),
            (&["a", "-b", "", "-c", "d"], "a\n\nd\n"),
            (&["-a", "", "-b", "", "-c", "", "d"], "d\n"),
            (&["a", "", "-b", "", "-c", "-d", "", "-e"], "a\n"),
            (&["-a", "", "-b"], ""),
            (&["a", "", "-b", "", "-c"], "a\n"),
        ] {
            assert_eq!(without(before), after, "{before:?}");
        }
    }
}
