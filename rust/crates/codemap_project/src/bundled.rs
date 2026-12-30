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

const HEAD: u64 = 64 * 1024;
const MINIFIED_FROM: u64 = 4 * 1024;
const MINIFIED_MEAN_LINE: usize = 500;

/// Code that a tool wrote: bundles, and files with very long lines.
pub(crate) fn is_bundled(root: &Path, path: &str) -> bool {
    has_bundled_name(path)
        || (MAY_BE_MINIFIED.is_match(path)
            && has_very_long_lines(&root.join(path)).unwrap_or(false))
}

pub(crate) fn has_bundled_name(path: &str) -> bool {
    NAME.is_match(&path.replace('\\', "/"))
}

fn has_very_long_lines(path: &Path) -> io::Result<bool> {
    let file = File::open(path)?;
    if file.metadata()?.len() < MINIFIED_FROM {
        return Ok(false);
    }
    let mut head = Vec::new();
    file.take(HEAD).read_to_end(&mut head)?;
    let is_open = usize::from(head.last() != Some(&b'\n'));
    let lines = head.split(|byte| *byte == b'\n').count() - 1 + is_open;
    Ok(head.len() > MINIFIED_MEAN_LINE * lines)
}
