use std::cmp::Reverse;

use rustc_hash::FxHashMap;

use crate::code::Code;
use crate::repeats::{Candidates, Repeat, repeats};

pub(crate) type Group = Repeat;

/// The longest repeats first, without those that a longer one already covers at
/// each of their places.
pub(crate) fn groups(code: &Code, candidates: &Candidates, min_tokens: u32) -> Vec<Group> {
    let mut repeats = repeats(code, candidates, min_tokens);
    repeats.sort_by(|a, b| {
        let key = |repeat: &Repeat| (Reverse(repeat.length), Reverse(repeat.starts.len()));
        key(a).cmp(&key(b)).then_with(|| a.starts.cmp(&b.starts))
    });
    let mut kept: Vec<Group> = Vec::new();
    let mut kept_at: FxHashMap<u32, Vec<usize>> = FxHashMap::default();
    for repeat in repeats {
        let is_covered = kept_at.get(&repeat.starts[0]).is_some_and(|groups| {
            groups.iter().any(|&group| {
                let starts = &kept[group].starts;
                repeat.starts.iter().all(|start| starts.binary_search(start).is_ok())
            })
        });
        if is_covered {
            continue;
        }
        for &start in &repeat.starts {
            kept_at.entry(start).or_default().push(kept.len());
        }
        kept.push(repeat);
    }
    kept
}
