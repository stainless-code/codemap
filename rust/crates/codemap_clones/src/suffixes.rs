//! All ends of a text in order. Those that start the same are neighbours.

const NONE: u32 = u32::MAX;

/// Where the ends of `text` start, in their order. Each number in `text` is below
/// `numbers`.
///
/// This is SA-IS (Nong, Zhang and Chan, 2009): it takes as long as the text is.
pub(crate) fn suffix_array(text: &[u32], numbers: usize) -> Vec<u32> {
    let length = text.len();
    if length < 2 {
        return (0..number(length)).collect();
    }
    // Whether the end from here on comes before the next one.
    let mut is_small = vec![false; length];
    for at in (0..length - 1).rev() {
        is_small[at] = match text[at].cmp(&text[at + 1]) {
            std::cmp::Ordering::Equal => is_small[at + 1],
            order => order.is_lt(),
        };
    }
    let buckets = Buckets::of(text, &is_small, numbers);
    let is_valley = |at: usize| at > 0 && is_small[at] && !is_small[at - 1];
    let valleys: Vec<u32> = (0..length).filter(|&at| is_valley(at)).map(number).collect();
    let mut order = buckets.order(text, &is_small, &valleys);
    if valleys.is_empty() {
        return order;
    }

    // The valleys are now in the order of the text up to the next valley. Give
    // each such piece a number, and sort the text that these numbers make.
    let mut place = vec![NONE; length];
    for (index, &valley) in valleys.iter().enumerate() {
        place[valley as usize] = number(index);
    }
    order.retain(|&at| place[at as usize] != NONE);
    let piece = |valley: u32| {
        let next = valleys.get(place[valley as usize] as usize + 1);
        &text[valley as usize..next.map_or(length, |&next| next as usize + 1)]
    };
    let mut shorter = vec![0; valleys.len()];
    let mut last = 0;
    for pair in order.windows(2) {
        // The last piece ends with the text, so it is like no other.
        let reaches_end = pair.iter().any(|&at| Some(&at) == valleys.last());
        last += u32::from(reaches_end || piece(pair[0]) != piece(pair[1]));
        shorter[place[pair[1] as usize] as usize] = last;
    }
    drop((order, place));
    let mut sorted = suffix_array(&shorter, last as usize + 1);
    for at in &mut sorted {
        *at = valleys[*at as usize];
    }
    buckets.order(text, &is_small, &sorted)
}

/// Where the ends that start with each number go.
struct Buckets {
    /// First those that come after their next one, then the small ones.
    large: Vec<u32>,
    small: Vec<u32>,
}

impl Buckets {
    fn of(text: &[u32], is_small: &[bool], numbers: usize) -> Self {
        let (mut large, mut small) = (vec![0; numbers + 1], vec![0; numbers + 1]);
        for (&symbol, &is_small) in text.iter().zip(is_small) {
            if is_small {
                large[symbol as usize + 1] += 1;
            } else {
                small[symbol as usize] += 1;
            }
        }
        for symbol in 0..=numbers {
            small[symbol] += large[symbol];
            if symbol < numbers {
                large[symbol + 1] += small[symbol];
            }
        }
        Self { large, small }
    }

    /// The order of all ends that follows from the order of the valleys.
    fn order(&self, text: &[u32], is_small: &[bool], valleys: &[u32]) -> Vec<u32> {
        let mut order = vec![NONE; text.len()];
        let mut next = self.small.clone();
        for &valley in valleys {
            put(&mut order, &mut next[text[valley as usize] as usize], valley);
        }
        next.clone_from(&self.large);
        let last = text.len() - 1;
        put(&mut order, &mut next[text[last] as usize], number(last));
        for index in 0..order.len() {
            if let Some(before) = before(order[index])
                && !is_small[before as usize]
            {
                put(&mut order, &mut next[text[before as usize] as usize], before);
            }
        }
        next.clone_from(&self.large);
        for index in (0..order.len()).rev() {
            if let Some(before) = before(order[index])
                && is_small[before as usize]
            {
                let end = &mut next[text[before as usize] as usize + 1];
                *end -= 1;
                order[*end as usize] = before;
            }
        }
        order
    }
}

fn put(order: &mut [u32], next: &mut u32, at: u32) {
    order[*next as usize] = at;
    *next += 1;
}

fn before(at: u32) -> Option<u32> {
    if at == NONE { None } else { at.checked_sub(1) }
}

fn number(at: usize) -> u32 {
    codemap_text::count(at)
}

/// How many numbers each end has in common with the one before it in the order.
///
/// Kasai and others, 2001: from one place in the text to the next, at most one
/// number is lost.
pub(crate) fn common_prefixes(text: &[u32], order: &[u32]) -> Vec<u32> {
    let mut place = vec![0_u32; text.len()];
    for (index, &at) in order.iter().enumerate() {
        place[at as usize] = number(index);
    }
    let mut common = vec![0; text.len()];
    let mut length = 0;
    for (at, &index) in place.iter().enumerate() {
        let Some(before) = index.checked_sub(1) else {
            length = 0;
            continue;
        };
        let other = order[before as usize] as usize;
        let rest = text[at + length..].iter().zip(&text[other + length..]);
        length += rest.take_while(|(a, b)| a == b).count();
        common[index as usize] = number(length);
        length = length.saturating_sub(1);
    }
    common
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(text: &[u32]) {
        let mut expected: Vec<u32> = (0..number(text.len())).collect();
        expected.sort_by_key(|&at| &text[at as usize..]);
        let numbers = text.iter().max().map_or(0, |&most| most as usize + 1);

        let order = suffix_array(text, numbers);

        assert_eq!(order, expected, "{text:?}");
        let common = common_prefixes(text, &order);
        for (index, pair) in order.windows(2).enumerate() {
            let [a, b] = [pair[0], pair[1]].map(|at| &text[at as usize..]);
            let same = a.iter().zip(b).take_while(|(a, b)| a == b).count();
            assert_eq!(common[index + 1], number(same), "{text:?}");
        }
        assert_eq!(common.first().copied().unwrap_or(0), 0);
    }

    #[test]
    fn sorts_all_short_texts() {
        for length in 0..=7 {
            for mut code in 0..3_u32.pow(length) {
                let text: Vec<u32> = (0..length)
                    .map(|_| {
                        let symbol = code % 3;
                        code /= 3;
                        symbol
                    })
                    .collect();
                check(&text);
            }
        }
    }

    #[test]
    fn sorts_longer_texts() {
        let mut state = 20_260_601_u32;
        let mut random = |below: u32| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 16) % below
        };
        for numbers in [1, 2, 3, 10, 1000] {
            for _ in 0..30 {
                let length = random(300);
                check(&(0..length).map(|_| random(numbers)).collect::<Vec<_>>());
            }
        }
    }
}
