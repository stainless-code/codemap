//! Runs of tokens that are there more than once, and can't be longer in either
//! direction without losing one of their places.

use std::ops::Range;

use rayon::prelude::*;
use rustc_hash::FxHashSet;

use crate::code::Code;
use crate::hashes::{Hashes, Rolling};
use crate::suffixes::{common_prefixes, suffix_array};

/// What is repeated more often is boilerplate, such as generated code and long
/// lists of imports.
const MOST_PLACES: usize = 100;

pub(crate) struct Repeat {
    /// The tokens from the first to the last one that stands in the code.
    pub(crate) starts: Vec<u32>,
    /// Without markers.
    pub(crate) length: u32,
    /// The place of the last token, from the first one.
    pub(crate) last_token: u32,
}

pub(crate) fn repeats(code: &Code, tokens: Vec<u32>, min_tokens: u32) -> Vec<Repeat> {
    let candidates = Candidates::of(code, tokens, min_tokens);
    let text = &candidates.text;
    let order = suffix_array(text, candidates.numbers);
    let common = common_prefixes(text, &order);
    let mut code_before = Vec::with_capacity(text.len() + 1);
    code_before.push(0);
    for &token in text {
        let is_code = token < code.texts() && !code.is_marker(token);
        code_before.push(code_before[code_before.len() - 1] + u32::from(is_code));
    }

    let mut found = Vec::new();
    for_each_shared_start(&common, |tokens, places| {
        if tokens < min_tokens || places.len() > MOST_PLACES {
            return;
        }
        let places = &order[places];
        let first = places[0] as usize;
        let run = first..first + tokens as usize;
        let length = code_before[run.end] - code_before[run.start];
        if length < min_tokens || !candidates.differ_before(places) {
            return;
        }
        let is_code = |token: &u32| !code.is_marker(*token);
        let run = &text[run];
        let (Some(skipped), Some(last)) =
            (run.iter().position(is_code), run.iter().rposition(is_code))
        else {
            return;
        };
        // A copy ends on the line where its last node ends, if all of them end there.
        let ends_together = run.get(last + 1).is_some_and(|&next| code.is_end(next));
        let skipped = codemap_text::count(skipped);
        let mut starts: Vec<u32> =
            places.iter().map(|&place| candidates.origin[place as usize] + skipped).collect();
        starts.sort_unstable();
        found.push(Repeat {
            starts,
            length,
            last_token: codemap_text::count(last) - skipped + u32::from(ends_together),
        });
    });
    found
}

/// Calls `visit` for each set of neighbours that start with the same tokens, with
/// how many tokens that are, and where the neighbours are in the order.
fn for_each_shared_start(common: &[u32], mut visit: impl FnMut(u32, Range<usize>)) {
    let mut open: Vec<(u32, usize)> = Vec::new();
    // The 0 ends all that are still open.
    for (index, &tokens) in common.iter().chain(&[0]).enumerate().skip(1) {
        let mut from = index - 1;
        while let Some(&(deeper, start)) = open.last().filter(|(deeper, _)| *deeper > tokens) {
            open.pop();
            visit(deeper, start..index);
            from = start;
        }
        if open.last().map_or(0, |&(deeper, _)| deeper) < tokens {
            open.push((tokens, from));
        }
    }
}

/// The parts of the code that may be repeated, usually a small share of it.
///
/// A repeat with enough tokens has a window in it: the shortest run from one
/// token on that has just enough of them. So only windows that are there twice
/// matter. They are told apart by a hash. When two different ones have the same,
/// some more code is kept, which changes nothing.
struct Candidates {
    /// Before each part is a number that is nowhere else.
    text: Vec<u32>,
    /// Where each token of `text` is in the code.
    origin: Vec<u32>,
    texts: u32,
    /// What is in the code before each part. Nothing at the start of a file.
    before: Vec<Option<u32>>,
    numbers: usize,
}

impl Candidates {
    fn of(code: &Code, tokens: Vec<u32>, min_tokens: u32) -> Self {
        let once = Hashes::with_room_for(tokens.len());
        let repeated: Vec<u64> = code
            .files
            .par_iter()
            .flat_map_iter(|file| {
                let of_file = &tokens[file.start as usize..file.end as usize];
                Windows::new(code, of_file, min_tokens).map(|(_, hash)| hash)
            })
            .filter(|&hash| once.add(hash))
            .collect();
        drop(once);
        let repeated: FxHashSet<u64> = repeated.into_iter().collect();
        let parts: Vec<Vec<Range<usize>>> = code
            .files
            .par_iter()
            .map(|file| {
                let of_file = &tokens[file.start as usize..file.end as usize];
                let mut parts: Vec<Range<usize>> = Vec::new();
                for (window, hash) in Windows::new(code, of_file, min_tokens) {
                    if !repeated.contains(&hash) {
                        continue;
                    }
                    match parts.last_mut().filter(|part| window.start <= part.end) {
                        Some(part) => part.end = window.end,
                        None => parts.push(window),
                    }
                }
                parts
            })
            .collect();

        let texts = code.texts();
        let (mut text, mut origin, mut before) = (Vec::new(), Vec::new(), Vec::new());
        for (file, parts) in code.files.iter().zip(parts) {
            for part in parts {
                text.push(texts + codemap_text::count(before.len()));
                origin.push(u32::MAX);
                let part = part.start + file.start as usize..part.end + file.start as usize;
                before.push((part.start > file.start as usize).then(|| tokens[part.start - 1]));
                text.extend(&tokens[part.clone()]);
                origin.extend(part.map(codemap_text::count));
            }
        }
        // What follows needs room too.
        drop(tokens);
        let numbers = texts as usize + before.len();
        Self { text, origin, texts, before, numbers }
    }

    /// Otherwise each copy could start one token earlier.
    fn differ_before(&self, places: &[u32]) -> bool {
        let mut before = places.iter().map(|&place| {
            let token = self.text[place as usize - 1];
            token.checked_sub(self.texts).map_or(Some(token), |part| self.before[part as usize])
        });
        let first = before.next().flatten();
        first.is_none() || before.any(|token| token != first)
    }
}

/// All windows of a file, with a hash. They start and end with a token that
/// stands in the code. The range goes on to the markers around them.
struct Windows<'a> {
    code: &'a Code,
    tokens: &'a [u32],
    min_tokens: u32,
    /// After the last window.
    before: usize,
    start: usize,
    end: usize,
    found: u32,
    hash: Rolling,
}

impl<'a> Windows<'a> {
    fn new(code: &'a Code, tokens: &'a [u32], min_tokens: u32) -> Self {
        let hash = Rolling::default();
        let mut windows =
            Self { code, tokens, min_tokens, before: 0, start: 0, end: 0, found: 0, hash };
        windows.start = windows.markers_at(0);
        windows.end = windows.start;
        windows
    }

    fn markers_at(&self, place: usize) -> usize {
        self.tokens[place..].iter().take_while(|&&token| self.code.is_marker(token)).count()
    }
}

impl Iterator for Windows<'_> {
    type Item = (Range<usize>, u64);

    fn next(&mut self) -> Option<Self::Item> {
        while self.found < self.min_tokens {
            let token = *self.tokens.get(self.end)?;
            self.hash.push(token);
            self.found += u32::from(!self.code.is_marker(token));
            self.end += 1;
        }
        let window = self.before..self.end + self.markers_at(self.end);
        let hash = self.hash.value();
        self.before = self.start + 1;
        let next = self.before + self.markers_at(self.before);
        for &token in &self.tokens[self.start..next.min(self.end)] {
            self.hash.pop(token);
        }
        self.start = next;
        self.end = self.end.max(next);
        self.found -= 1;
        Some((window, hash))
    }
}
