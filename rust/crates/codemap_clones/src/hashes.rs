use std::sync::atomic::{AtomicU64, Ordering};

/// A set of hashes for several threads. It may also know a few that nobody added.
/// That has to be rare, because each of them keeps a whole window. So a hash has
/// several bits, all in one word.
///
/// Putze, Sanders and Singler, 2007: "Cache-, Hash- and Space-Efficient Bloom Filters".
pub(crate) struct Hashes {
    words: Vec<AtomicU64>,
}

impl Hashes {
    /// About a third of the tokens start a window, and then a word has three.
    pub(crate) fn with_room_for(tokens: usize) -> Self {
        Self { words: (0..=tokens / 8).map(|_| AtomicU64::new(0)).collect() }
    }

    /// Whether it was there already.
    pub(crate) fn add(&self, hash: u64) -> bool {
        const BITS: u32 = 5;
        let bits = (0..BITS).fold(0, |bits, index| bits | 1 << (hash >> (6 * index) & 63));
        let share = (u128::from(hash) * self.words.len() as u128) >> 64;
        let word = usize::try_from(share).expect("less than there are words");
        self.words[word].fetch_or(bits, Ordering::Relaxed) & bits == bits
    }
}

const BASE: u64 = 0x9e37_79b9_7f4a_7c15;
const INVERSE: u64 = inverse(BASE);

/// The hash of a queue of tokens.
///
/// Karp and Rabin, 1987: "Efficient randomized pattern-matching algorithms".
pub(crate) struct Rolling {
    sum: u64,
    /// `BASE` for each token in it, multiplied.
    weight: u64,
}

impl Default for Rolling {
    fn default() -> Self {
        Self { sum: 0, weight: 1 }
    }
}

impl Rolling {
    pub(crate) fn push(&mut self, token: u32) {
        self.sum = self.sum.wrapping_mul(BASE).wrapping_add(value(token));
        self.weight = self.weight.wrapping_mul(BASE);
    }

    /// Takes out the first one, which is `token`.
    pub(crate) fn pop(&mut self, token: u32) {
        self.weight = self.weight.wrapping_mul(INVERSE);
        self.sum = self.sum.wrapping_sub(value(token).wrapping_mul(self.weight));
    }

    pub(crate) fn value(&self) -> u64 {
        mixed(self.sum)
    }
}

/// Without the 1, tokens with the number 0 at the start would not count.
fn value(token: u32) -> u64 {
    mixed(u64::from(token) + 1)
}

/// The end of MurmurHash3: each bit depends on all others.
fn mixed(value: u64) -> u64 {
    let value = (value ^ value >> 33).wrapping_mul(0xff51_afd7_ed55_8ccd);
    let value = (value ^ value >> 33).wrapping_mul(0xc4ce_b9fe_1a85_ec53);
    value ^ value >> 33
}

/// What takes back a multiplication by an odd number.
const fn inverse(odd: u64) -> u64 {
    let mut inverse = odd;
    // The first three bits are right, and each round doubles them.
    let mut right_bits = 3;
    while right_bits < u64::BITS {
        inverse = inverse.wrapping_mul(2_u64.wrapping_sub(odd.wrapping_mul(inverse)));
        right_bits *= 2;
    }
    inverse
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hash_depends_only_on_what_is_in_the_queue() {
        let hash_of = |tokens: &[u32]| {
            let mut hash = Rolling::default();
            for &token in tokens {
                hash.push(token);
            }
            hash
        };
        let mut hash = hash_of(&[7, 0, 0, 1, 2, 3]);
        for token in [7, 0, 0] {
            hash.pop(token);
        }
        assert_eq!(hash.value(), hash_of(&[1, 2, 3]).value());
        assert_ne!(hash.value(), hash_of(&[0, 1, 2, 3]).value());
        assert_ne!(hash.value(), hash_of(&[3, 2, 1]).value());
    }

    #[test]
    fn knows_what_was_added() {
        let hashes = Hashes::with_room_for(3000);
        let new = (0..1000).filter(|&number| !hashes.add(mixed(number))).count();
        assert!(new > 980, "{new}");
        assert!((0..1000).all(|number| hashes.add(mixed(number))));
    }
}
