use std::fmt::Write;

/// The nearest names, for a word that was probably mistyped.
pub fn did_you_mean(input: &str, names: &[&str]) -> String {
    let needle = input.to_lowercase();
    let mut near: Vec<(usize, &str)> = names
        .iter()
        .map(|name| (distance(&needle, &name.to_lowercase()), *name))
        .filter(|(distance, name)| {
            *distance <= 2.max(needle.chars().count() / 3)
                || name.to_lowercase().starts_with(&needle)
        })
        .collect();
    near.sort_by_key(|(distance, name)| (*distance, name.to_lowercase()));
    let mut hint = String::new();
    for (index, (_, name)) in near.iter().take(3).enumerate() {
        let start = if index == 0 { " Did you mean" } else { "," };
        write!(hint, "{start} `{name}`").expect("a text takes everything");
    }
    if !hint.is_empty() {
        hint.push('?');
    }
    hint
}

fn distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, from) in a.chars().enumerate() {
        let mut before = row[0];
        row[0] = i + 1;
        for (j, to) in b.iter().enumerate() {
            let replaced = before + usize::from(from != *to);
            before = row[j + 1];
            row[j + 1] = replaced.min(row[j] + 1).min(before + 1);
        }
    }
    row[b.len()]
}
