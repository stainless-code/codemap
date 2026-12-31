use std::fmt::Write;

/// The nearest names, for a word that was probably mistyped.
pub fn did_you_mean(input: &str, names: &[&str]) -> String {
    let mut hint = String::new();
    for (index, name) in nearest(input, names).iter().take(3).enumerate() {
        let start = if index == 0 { " Did you mean" } else { "," };
        write!(hint, "{start} `{name}`").expect("a text takes everything");
    }
    if !hint.is_empty() {
        hint.push('?');
    }
    hint
}

/// What somebody may have meant with a pattern that fits none of `files`:
/// `src/ui/**` for `src/iu/**`. With nothing alike, the nearest folder that is
/// there. A pattern without `*` counts as the start of a path.
pub fn near_pattern(pattern: &str, files: &[&str]) -> String {
    let is_sign = |c| matches!(c, '*' | '?' | '[' | '{');
    let plain = pattern.trim_start_matches("./").trim_start_matches('/');
    let fixed = plain.find(is_sign).map_or(plain, |at| &plain[..at]);
    let mut folder = String::new();
    let mut parts = fixed.split('/').peekable();
    while let Some(part) = parts.next() {
        let is_last = parts.peek().is_none();
        if part.is_empty() || is_last && fixed.len() < plain.len() {
            break;
        }
        let mut names: Vec<&str> = files
            .iter()
            .filter_map(|file| {
                let mut rest = file.strip_prefix(&*folder)?.split('/');
                // Behind a folder in the pattern, a file is of no use.
                rest.next().filter(|_| is_last || rest.next().is_some())
            })
            .collect();
        names.sort_unstable();
        names.dedup();
        if !names.contains(&part) {
            return match nearest(part, &names).first() {
                Some(name) => {
                    let rest = &plain[folder.len() + part.len()..];
                    format!(" Did you mean `{folder}{name}{rest}`?")
                }
                None if folder.is_empty() => String::new(),
                None => format!(" The nearest folder is `{folder}`."),
            };
        }
        folder = format!("{folder}{part}/");
    }
    if plain.contains('{') {
        return " A pattern can't have `{a,b}`, so write one for each.".to_owned();
    }
    let has_files = files.iter().any(|file| file.starts_with(&*folder));
    if fixed.len() == plain.len() && has_files {
        return format!(" Did you mean `{folder}**`?");
    }
    if plain.len() < pattern.len() {
        return format!(" Did you mean `{plain}`?");
    }
    if folder.is_empty() { String::new() } else { format!(" The nearest folder is `{folder}`.") }
}

/// Names that are spelled alike, the best one first.
fn nearest<'a>(input: &str, names: &[&'a str]) -> Vec<&'a str> {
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
    near.into_iter().map(|(_, name)| name).collect()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_folder_that_a_pattern_means() {
        let files = ["src/ui/a.ts", "src/server/db.ts", "lib/x.ts", "main.ts"];
        for (pattern, hint) in [
            ("src/iu/**", " Did you mean `src/ui/**`?"),
            ("scr/ui/*.ts", " Did you mean `src/ui/*.ts`?"),
            ("src/iu/", " Did you mean `src/ui/`?"),
            ("src/server/bd.ts", " Did you mean `src/server/db.ts`?"),
            ("src/billing/**", " The nearest folder is `src/`."),
            ("src/ui/*.vue", " The nearest folder is `src/ui/`."),
            ("src/ui", " Did you mean `src/ui/**`?"),
            ("./src/ui/**", " Did you mean `src/ui/**`?"),
            ("/lib/**", " Did you mean `lib/**`?"),
            ("src/*.{js,jsx}", " A pattern can't have `{a,b}`, so write one for each."),
            ("nothing/like/it/**", ""),
            ("*.vue", ""),
        ] {
            assert_eq!(near_pattern(pattern, &files), hint, "{pattern}");
        }
    }
}
