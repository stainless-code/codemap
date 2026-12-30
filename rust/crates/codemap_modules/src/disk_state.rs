//! What tells whether something on the disk has changed, in the form in which
//! the index stores it.

use std::path::Path;

use codemap_text::js;
use sha2::{Digest, Sha256};

/// Instead of a state: the file is newer than what was read of it.
pub(crate) const CHANGED_SINCE_READ: &str = "changed since read";
/// Some file systems store times in steps of two seconds.
const TIME_STEP: f64 = 2000.0;

struct State {
    file: u64,
    size: u64,
    /// Milliseconds since 1970, with what is left of the nanoseconds.
    modified: f64,
    changed: f64,
}

impl State {
    fn of(path: &Path) -> Option<Self> {
        let found = codemap_disk::metadata(path).ok()?;
        Some(Self::read(&found))
    }

    #[cfg(unix)]
    #[expect(clippy::cast_precision_loss, reason = "JavaScript has only such numbers")]
    fn read(found: &std::fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        let milliseconds =
            |seconds: i64, rest: i64| (seconds as f64).mul_add(1000.0, rest as f64 / 1e6);
        Self {
            file: found.ino(),
            size: found.size(),
            modified: milliseconds(found.mtime(), found.mtime_nsec()),
            changed: milliseconds(found.ctime(), found.ctime_nsec()),
        }
    }

    /// Rust doesn't tell the number of a file and when its settings changed.
    #[cfg(not(unix))]
    fn read(found: &std::fs::Metadata) -> Self {
        let modified = found.modified().ok();
        let modified = modified.and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
        let modified = modified.map_or(0.0, |passed| passed.as_secs_f64() * 1000.0);
        Self { file: 0, size: found.len(), modified, changed: modified }
    }

    fn text(&self) -> String {
        let Self { file, size, modified, changed } = self;
        format!("{file},{size},{},{}", js::number(*modified), js::number(*changed))
    }
}

/// `None` if there is nothing. Follows links.
pub(crate) fn state_of(path: &Path) -> Option<String> {
    State::of(path).map(|state| state.text())
}

/// The state, if it was the same at `read_at`, in milliseconds since 1970.
#[expect(clippy::cast_precision_loss, reason = "JavaScript has only such numbers")]
pub(crate) fn state_before(path: &Path, read_at: i64) -> Option<String> {
    let state = State::of(path)?;
    let step = if state.changed % 1000.0 == 0.0 { TIME_STEP } else { 0.0 };
    (state.changed + step < read_at as f64).then(|| state.text())
}

pub(crate) fn hash(text: &str) -> String {
    let digest = Sha256::digest(text);
    let digits = digest.iter().flat_map(|byte| [byte >> 4, byte & 15]);
    digits.filter_map(|digit| char::from_digit(digit.into(), 16)).collect()
}

/// `None` if it can't be read.
pub(crate) fn hash_of_file(path: &Path) -> Option<String> {
    let bytes = codemap_disk::read(path).ok()?;
    Some(hash(&String::from_utf8_lossy(&bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_state_only_counts_if_it_is_older_than_the_look() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"));
        assert!(state_of(path).is_some());
        assert_eq!(state_before(path, i64::MAX), state_of(path));
        assert_eq!(state_before(path, 0), None);
        assert_eq!(state_of(&path.join("nothing")), None);
    }

    #[test]
    fn a_hash_is_written_as_in_node() {
        let expected = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";
        assert_eq!(hash("[]"), expected);
    }
}
