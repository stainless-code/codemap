//! The folder that keeps the indexes of other commits, one folder for each.

use std::fmt::Write;
use std::fs;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::SystemTime;

use codemap_index::{UNFINISHED, base_folder, remove_base, remove_old_bases, start_of_base_names};
use sha2::{Digest, Sha256};

const MAX_ENTRIES: usize = 5;
const MAX_BYTES: u64 = 500 * 1024 * 1024;
/// `identity` holds all that decides what the index of one commit looks like.
pub(super) fn entry(state_dir: &Path, sha: &str, identity: &str) -> PathBuf {
    base_folder(state_dir).join(format!("{}{sha}-{}", start_of_base_names(), short_hash(identity)))
}

pub(super) fn short_hash(text: &str) -> String {
    let mut short = String::new();
    for byte in Sha256::digest(text).iter().take(8) {
        write!(short, "{byte:02x}").expect("a text takes everything");
    }
    short
}

/// A folder that nobody else writes to. It is deleted unless it is kept.
pub(super) struct Unfinished {
    pub(super) path: PathBuf,
    is_kept: bool,
}

impl Unfinished {
    pub(super) fn new(state_dir: &Path, sha: &str) -> Self {
        static COUNT: AtomicU32 = AtomicU32::new(0);
        let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
        let count = COUNT.fetch_add(1, Ordering::Relaxed);
        let name = format!("{UNFINISHED}{sha}.{}.{}.{count}", process::id(), now.as_nanos());
        Self { path: base_folder(state_dir).join(name), is_kept: false }
    }

    /// Whether it has the other name now.
    pub(super) fn keep_as(&mut self, path: &Path) -> bool {
        self.is_kept = fs::rename(&self.path, path).is_ok();
        self.is_kept
    }
}

impl Drop for Unfinished {
    fn drop(&mut self) {
        if !self.is_kept {
            remove_base(&self.path);
        }
    }
}

struct Entry {
    path: PathBuf,
    modified: SystemTime,
    size: u64,
}

/// Deletes what [`remove_old_bases`] does, and the oldest indexes if there are
/// too many. `kept` stays in any case.
pub fn tidy_cache(state_dir: &Path, kept: Option<&Path>) {
    remove_old_bases(state_dir);
    let Ok(found) = fs::read_dir(base_folder(state_dir)) else { return };
    let mut entries: Vec<Entry> = found
        .flatten()
        .filter(|found| !found.file_name().to_string_lossy().starts_with(UNFINISHED))
        .map(|found| found.path())
        .filter(|path| kept != Some(&**path))
        .filter_map(|path| {
            let found = fs::metadata(&path).ok().filter(fs::Metadata::is_dir)?;
            let modified = found.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            Some(Entry { size: size_of(&path), path, modified })
        })
        .collect();
    entries.sort_by_key(|entry| entry.modified);
    let mut left = entries.len();
    let mut size: u64 = entries.iter().map(|entry| entry.size).sum();
    for entry in entries {
        if left <= MAX_ENTRIES && size <= MAX_BYTES {
            break;
        }
        remove_base(&entry.path);
        left -= 1;
        size -= entry.size;
    }
}

fn size_of(folder: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(folder) else { return 0 };
    entries
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => size_of(&entry.path()),
            _ => entry.metadata().map_or(0, |found| found.len()),
        })
        .sum()
}
