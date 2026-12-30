use regress::Regex;

/// A regular expression of the TypeScript version, as it stands there.
pub(crate) fn pattern(source: &str, flags: &str) -> Regex {
    Regex::with_flags(source, flags).expect("a valid pattern")
}
