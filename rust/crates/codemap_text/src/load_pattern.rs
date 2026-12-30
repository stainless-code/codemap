use serde::{Deserialize, Serialize};

/// What `import.meta.glob` or `require.context` loads, as the index stores it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct LoadPattern {
    /// As the code has them, from the folder of the file. One with `!` leaves
    /// files out.
    pub patterns: Vec<String>,
    /// `/\.vue$/i`: the names that count, for `require.context`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub names: Option<String>,
    /// Some part is only known when the code runs, so these are too many files.
    #[serde(default, rename = "open", skip_serializing_if = "is_false")]
    pub is_open: bool,
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde asks like this")]
const fn is_false(value: &bool) -> bool {
    !*value
}

/// A path as the pattern that only takes this path.
pub fn escaped_glob(path: &str) -> String {
    let mut escaped = String::new();
    for c in path.chars() {
        if r"()[]{}!*?+@|\".contains(c) {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}
