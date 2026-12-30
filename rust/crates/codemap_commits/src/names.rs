const NAMED: usize = 3;

/// `1 file` or `1,234 files`
pub fn count(amount: usize, one: &str) -> String {
    let digits = amount.to_string();
    let mut text = String::new();
    for (at, digit) in digits.char_indices() {
        if at > 0 && (digits.len() - at).is_multiple_of(3) {
            text.push(',');
        }
        text.push(digit);
    }
    format!("{text} {one}{}", if amount == 1 { "" } else { "s" })
}

/// The first ones, and how many more there are.
pub fn name_paths(paths: &[String]) -> String {
    let named = paths.iter().take(NAMED).map(String::as_str).collect::<Vec<_>>().join(", ");
    match paths.len().checked_sub(NAMED) {
        Some(more) if more > 0 => format!("{named} and {more} more"),
        _ => named,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_with_separators() {
        for (amount, text) in [(1, "1 file"), (0, "0 files"), (1_234_567, "1,234,567 files")] {
            assert_eq!(count(amount, "file"), text);
        }
    }
}
