//! Changes to the text of one file.

use std::ops::Range;

use codemap_js::Lines;
use codemap_js::oxc::span::Span;
use codemap_text::count;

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

    pub(super) fn remove(&mut self, place: Range<usize>) {
        self.replace(place, "");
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
