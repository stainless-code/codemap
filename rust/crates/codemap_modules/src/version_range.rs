//! Whether a workspace takes its own package for a range. Only the common forms.

use codemap_text::js;

type Version = [f64; 3];

pub(crate) fn satisfies(version: &str, range: &str) -> bool {
    let release = version.split('+').next().unwrap_or_default();
    let (release, is_pre_release) =
        release.split_once('-').map_or((release, false), |(release, _)| (release, true));
    let actual = parse(release);
    range.split("||").any(|part| {
        let part = js::trim(part);
        let conditions = conditions_in(part);
        if conditions.iter().all(|condition| matches!(condition.as_str(), "" | "*" | "x" | "X")) {
            return true;
        }
        let exact = part.strip_prefix('=').unwrap_or(part);
        if conditions.len() == 1 && exact.strip_prefix('v').unwrap_or(exact) == version {
            return true;
        }
        match actual {
            Some(actual) if !is_pre_release => conditions.iter().all(|text| allows(text, actual)),
            _ => false,
        }
    })
}

/// `>= 1` is one condition.
fn conditions_in(part: &str) -> Vec<String> {
    let mut conditions: Vec<String> = Vec::new();
    for word in part.split(js::is_space).filter(|word| !word.is_empty()) {
        match conditions.last_mut() {
            Some(last) if last.ends_with(['<', '>', '=', '^', '~']) => last.push_str(word),
            _ => conditions.push(word.to_owned()),
        }
    }
    conditions
}

fn allows(condition: &str, actual: Version) -> bool {
    let operator = ["^", "~", ">=", "<=", ">", "<", "="]
        .into_iter()
        .find(|operator| condition.starts_with(operator));
    let rest = &condition[operator.map_or(0, str::len)..];
    let texts: Vec<&str> = rest.strip_prefix('v').unwrap_or(rest).split('.').collect();
    let is_any = |text: &str| matches!(text, "x" | "X" | "*");
    let is_valid = texts.len() <= 3
        && texts.iter().enumerate().all(|(at, text)| is_number(text) || (at > 0 && is_any(text)));
    if !is_valid {
        return is_any(condition);
    }
    let given: Vec<f64> = texts.iter().filter_map(|text| number(text)).collect();
    let mut lowest: Version = [0.0; 3];
    lowest[..given.len()].copy_from_slice(&given);
    let last = given.len() - 1;
    let is_below = |place: usize| is_less(actual, next(lowest, place));
    let is_from = !is_less(actual, lowest);
    let is_in_given = is_from && is_below(last);
    match operator {
        None | Some("=") => is_in_given,
        Some(">=") => is_from,
        Some("<") => !is_from,
        Some(">") => is_from && !is_in_given,
        Some("<=") => !is_from || is_in_given,
        Some("~") => is_from && is_below(last.min(1)),
        _ => is_from && is_below(last.min(lowest.iter().position(|part| *part > 0.0).unwrap_or(2))),
    }
}

/// The first version after all that begin the same, up to `place`.
fn next(version: Version, place: usize) -> Version {
    let mut next = [0.0; 3];
    next[..place].copy_from_slice(&version[..place]);
    next[place] = version[place] + 1.0;
    next
}

fn is_less(a: Version, b: Version) -> bool {
    a.partial_cmp(&b).is_some_and(std::cmp::Ordering::is_lt)
}

fn parse(release: &str) -> Option<Version> {
    let release = release.strip_prefix('v').unwrap_or(release);
    let parts: Vec<f64> = release.split('.').map(number).collect::<Option<_>>()?;
    parts.try_into().ok()
}

fn is_number(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn number(text: &str) -> Option<f64> {
    is_number(text).then(|| text.parse().ok()).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The cases of `src/version-range.test.ts`, and the odd ones.
    #[test]
    fn ranges_are_read_like_in_the_typescript_version() {
        for (version, range, is_allowed) in [
            ("1.2.3", "*", true),
            ("1.2.3", "", true),
            ("1.0.0-beta.1", "*", true),
            ("1.2.3", "1.2.3", true),
            ("1.2.4", "1.2.3", false),
            ("1.2.3", "=1.2.3", true),
            ("1.2.3", "v1.2.3", true),
            ("1.9.0", "1", true),
            ("1.9.0", "1.x", true),
            ("1.3.0", "1.2", false),
            ("1.2.9", "1.2.*", true),
            ("1.9.0", "^1.2.3", true),
            ("1.2.2", "^1.2.3", false),
            ("2.0.0", "^1.2.3", false),
            ("0.2.9", "^0.2.3", true),
            ("0.3.0", "^0.2.3", false),
            ("0.0.4", "^0.0.3", false),
            ("0.9.0", "^0", true),
            ("1.2.9", "~1.2.3", true),
            ("1.3.0", "~1.2.3", false),
            ("1.9.0", "~1", true),
            ("3.0.0", ">=1.2.0", true),
            ("1.9.9", ">= 1.2.0 < 2", true),
            ("2.0.0", ">=1.2.0 <2.0.0", false),
            ("1.5.0", ">1", false),
            ("1.2.9", "<=1.2", true),
            ("2.4.0", "^1.0.0 || ^2.0.0", true),
            ("3.0.0", "^1.0.0 || ^2.0.0", false),
            ("1.1.0-beta.1", "^1.0.0", false),
            ("1.1.0-beta.1", "1.1.0-beta.1", true),
            ("1.0.0", "latest", false),
            ("1.0.0", "npm:other@1.0.0", false),
            ("1.5.0", "1.0.0 - 2.0.0", false),
            ("1.2.3", "^1.0.0", true),
            ("2.0.0", "^1.0.0", false),
            ("0.2.3", "^0.2", true),
            ("0.3.0", "^0.2", false),
            ("1.2.3", "~1.2", true),
            ("1.3.0", "~1.2", false),
            ("1.2.3", ">= 1 < 2", true),
            ("1.2.3", "1.x || 3", true),
            ("1.2.3-beta", "1.2.3-beta", true),
            ("1.2.3-beta", "^1.0.0", false),
            ("1.2.3", "1.0.0 - 2.0.0", false),
            ("1.2.3", "latest", false),
            ("1.2.3", ">1.2", false),
            ("1.2.3", "<=1.2", true),
        ] {
            assert_eq!(satisfies(version, range), is_allowed, "{version} in {range}");
        }
    }
}
