//! Parts of sentences.

const PATHS_NAMED: usize = 3;

/// `1,234 calls`
pub(crate) fn count(amount: usize, one: &str) -> String {
    format!("{} {one}{}", with_commas(amount), if amount == 1 { "" } else { "s" })
}

pub(crate) fn with_commas(amount: usize) -> String {
    let digits = amount.to_string();
    let mut written = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            written.push(',');
        }
        written.push(digit);
    }
    written
}

/// `a.ts, b.ts, c.ts and 2 more`
pub(crate) fn name_paths(paths: &[impl AsRef<str>]) -> String {
    let named: Vec<_> = paths.iter().take(PATHS_NAMED).map(AsRef::as_ref).collect();
    let named = named.join(", ");
    match paths.len().saturating_sub(PATHS_NAMED) {
        0 => named,
        more => format!("{named} and {more} more"),
    }
}

/// `one` for a single one, else `many`.
pub(crate) fn by_count<'a>(amount: usize, one: &'a str, many: &'a str) -> &'a str {
    if amount == 1 { one } else { many }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thousands_get_a_comma() {
        for (amount, written) in [(0, "0"), (999, "999"), (1000, "1,000"), (1_234_567, "1,234,567")]
        {
            assert_eq!(with_commas(amount), written);
        }
        assert_eq!(count(1, "call"), "1 call");
        assert_eq!(count(0, "call"), "0 calls");
    }
}
