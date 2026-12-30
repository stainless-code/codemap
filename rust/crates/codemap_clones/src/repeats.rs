//! Runs of tokens that are there more than once, and can't be longer in either
//! direction without losing one of their places.

use std::ops::Range;

use crate::code::Code;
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

pub(crate) fn repeats(code: &Code, min_tokens: u32) -> Vec<Repeat> {
    let candidates = Candidates::of(code, min_tokens);
    let text = &candidates.text;
    let order = suffix_array(text, candidates.numbers);
    let common = common_prefixes(text, &order);
    let mut code_before = Vec::with_capacity(text.len() + 1);
    code_before.push(0);
    for &token in text {
        let is_code = token < code.numbers() && !code.is_marker(token);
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
        if length < min_tokens || !candidates.differ_before(code, places) {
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
/// A repeat with enough tokens starts with a window: the shortest run from its
/// first token on that has just enough of them. So only windows that are there
/// twice matter. They are told apart by a hash. When two different ones have the
/// same, some more code is kept, which changes nothing.
struct Candidates {
    /// Between two parts is a number that is nowhere else.
    text: Vec<u32>,
    /// Where each token of `text` is in the code.
    origin: Vec<u32>,
    numbers: usize,
}

impl Candidates {
    fn of(code: &Code, min_tokens: u32) -> Self {
        let mut once = Hashes::with_room_for(code.tokens.len());
        let mut twice = Hashes::with_room_for(code.tokens.len());
        for_each_window(code, min_tokens, |_, _, hash| {
            if once.add(hash) {
                twice.add(hash);
            }
        });
        drop(once);
        let (mut text, mut origin) = (Vec::new(), Vec::new());
        let mut next_number = code.numbers();
        let (mut last_file, mut kept_to) = (0, 0);
        for_each_window(code, min_tokens, |file, window, hash| {
            if !twice.contains(hash) {
                return;
            }
            if file != last_file || window.start > kept_to {
                text.push(next_number);
                origin.push(u32::MAX);
                next_number += 1;
                last_file = file;
            }
            let new = kept_to.max(window.start)..window.end;
            if !new.is_empty() {
                text.extend(&code.tokens[new.clone()]);
                origin.extend(new.clone().map(codemap_text::count));
                kept_to = new.end;
            }
        });
        Self { text, origin, numbers: next_number as usize }
    }

    /// Otherwise each copy could start one token earlier.
    fn differ_before(&self, code: &Code, places: &[u32]) -> bool {
        let mut before = places.iter().map(|&place| {
            let origin = self.origin[place as usize];
            let is_first = code.files[code.file_at(origin)].start == origin;
            (!is_first).then(|| code.tokens[origin as usize - 1])
        });
        let first = before.next().flatten();
        first.is_none() || before.any(|token| token != first)
    }
}

/// Calls `visit` with the file, each of its windows and a hash of that. The window
/// that it gets goes on to the next token that stands in the code.
fn for_each_window(code: &Code, min_tokens: u32, mut visit: impl FnMut(usize, Range<usize>, u64)) {
    const BASE: u64 = 0x9e37_79b9_7f4a_7c15;
    let inverse = inverse(BASE);
    let value = |token: u32| (u64::from(token) + 1).wrapping_mul(0xd6e8_feb8_6659_fd93);
    for file in 0..code.files.len() {
        let tokens = code.tokens_of(file);
        let (mut end, mut found, mut hash, mut weight) = (tokens.start, 0, 0_u64, 1_u64);
        for start in tokens.clone() {
            while found < min_tokens && end < tokens.end {
                let token = code.tokens[end];
                hash = hash.wrapping_mul(BASE).wrapping_add(value(token));
                weight = weight.wrapping_mul(BASE);
                found += u32::from(!code.is_marker(token));
                end += 1;
            }
            if found < min_tokens {
                break;
            }
            let after = &code.tokens[end..tokens.end];
            let markers = after.iter().take_while(|&&token| code.is_marker(token)).count();
            visit(file, start..end + markers, hash);
            let token = code.tokens[start];
            weight = weight.wrapping_mul(inverse);
            hash = hash.wrapping_sub(value(token).wrapping_mul(weight));
            found -= u32::from(!code.is_marker(token));
        }
    }
}

/// What takes back a multiplication by an odd number.
fn inverse(odd: u64) -> u64 {
    // Each round doubles the number of right bits. The first three are always right.
    (0..5)
        .fold(odd, |inverse, _| inverse.wrapping_mul(2_u64.wrapping_sub(odd.wrapping_mul(inverse))))
}

/// A set of hashes that may also know a few that nobody added. That has to be
/// rare: each of them keeps a whole window. So a hash has several bits, all in one
/// word.
///
/// Putze, Sanders and Singler, 2007: "Cache-, Hash- and Space-Efficient Bloom Filters".
struct Hashes {
    words: Vec<u64>,
    shift: u32,
}

impl Hashes {
    fn with_room_for(count: usize) -> Self {
        let words = (count / 2).next_power_of_two().max(2);
        Self { words: vec![0; words], shift: 64 - words.trailing_zeros() }
    }

    #[expect(clippy::cast_possible_truncation, reason = "`shift` leaves as many bits as needed")]
    fn place(&self, hash: u64) -> (usize, u64) {
        let mixed = (hash ^ hash >> 32).wrapping_mul(0xff51_afd7_ed55_8ccd);
        let bits = (0..5).fold(0, |bits, index| bits | 1 << (mixed >> (6 * index) & 63));
        ((mixed >> self.shift) as usize, bits)
    }

    fn contains(&self, hash: u64) -> bool {
        let (word, bits) = self.place(hash);
        self.words[word] & bits == bits
    }

    /// Whether it was there already.
    fn add(&mut self, hash: u64) -> bool {
        let was_there = self.contains(hash);
        let (word, bits) = self.place(hash);
        self.words[word] |= bits;
        was_there
    }
}
