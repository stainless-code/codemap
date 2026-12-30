use std::fs::File;
use std::io::{self, Read};
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;

static NAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)(?:^|/)(?:\.yarn/releases/[^/]+\.[cm]?js|\.pnp\.[^/]*)$|\.min\.(?:[cm]?js|css)$",
    )
    .expect("a valid pattern")
});
static MAY_BE_MINIFIED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(?:[cm]?js|css)$").expect("a valid pattern"));

const HEAD: usize = 64 * 1024;
const MINIFIED_FROM: usize = 4 * 1024;
const MINIFIED_MEAN_LINE: usize = 500;

/// Code that a tool wrote: bundles, and files with very long lines.
pub(crate) fn is_bundled(root: &Path, path: &str) -> bool {
    let head = || {
        let mut head = Vec::new();
        File::open(root.join(path))?.take(HEAD as u64).read_to_end(&mut head)?;
        io::Result::Ok(head)
    };
    has_bundled_name(path)
        || (MAY_BE_MINIFIED.is_match(path) && head().is_ok_and(|head| has_very_long_lines(&head)))
}

/// The same for a file that was read already.
pub fn is_bundled_text(path: &str, bytes: &[u8]) -> bool {
    has_bundled_name(path)
        || (MAY_BE_MINIFIED.is_match(path) && has_very_long_lines(&bytes[..bytes.len().min(HEAD)]))
}

pub(crate) fn has_bundled_name(path: &str) -> bool {
    NAME.is_match(&path.replace('\\', "/"))
}

fn has_very_long_lines(head: &[u8]) -> bool {
    if head.len() < MINIFIED_FROM {
        return false;
    }
    let is_open = usize::from(head.last() != Some(&b'\n'));
    let lines = head.split(|byte| *byte == b'\n').count() - 1 + is_open;
    head.len() > MINIFIED_MEAN_LINE * lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn long_lines_make_a_bundle_and_so_does_a_name() {
        let lines = format!("{}\n", "x".repeat(520)).repeat(8);
        let is = |path: &str, text: &str| is_bundled_text(path, text.as_bytes());
        assert!(is("ends-with-break.js", &lines));
        assert!(is("ends-without.js", &lines[..lines.len() - 1]));
        assert!(is("LEGACY.JS", &"x".repeat(5000)));
        assert!(!is("small.js", &"x".repeat(600)));
        assert!(!is("data.json", &"x".repeat(5000)));
        for name in ["lib/jquery.MIN.JS", ".yarn\\releases\\yarn.cjs", "sub\\.pnp.cjs"] {
            assert!(is(name, ""), "{name}");
        }
    }
}
