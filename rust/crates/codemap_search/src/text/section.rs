use std::path::Path;

use rustc_hash::FxHashSet;

use super::Section;

const CODE: [&str; 35] = [
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "vue", "svelte", "astro", "c", "cc",
    "cpp", "cs", "dart", "ex", "exs", "go", "h", "hpp", "java", "kt", "kts", "lua", "php", "pl",
    "ps1", "py", "rb", "rs", "scala", "sh", "sql", "swift",
];

/// As in the view `test_files` of the index.
const IN_TEST_PATHS: [&str; 8] =
    ["/__tests__/", "/__mocks__/", "/test/", "/tests/", ".test.", ".test-d.", ".spec.", ".e2e."];

impl Section {
    pub(super) fn of(path: &str, indexed_tests: &FxHashSet<String>) -> Self {
        let from_root = format!("/{path}");
        if indexed_tests.contains(path) || IN_TEST_PATHS.iter().any(|part| from_root.contains(part))
        {
            Self::Tests
        } else if is_code(path) {
            Self::Code
        } else {
            Self::Other
        }
    }
}

pub(super) fn is_code(path: &str) -> bool {
    ending(path).is_some_and(|ending| CODE.contains(&&*ending.to_ascii_lowercase()))
}

/// Without the dot. A name that only starts with a dot has none.
pub(super) fn ending(path: &str) -> Option<&str> {
    Path::new(path).extension().and_then(|ending| ending.to_str()).filter(|one| !one.is_empty())
}
