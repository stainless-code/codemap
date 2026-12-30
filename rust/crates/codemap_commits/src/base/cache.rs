//! The folder that keeps the indexes of other commits, one folder for each.

use std::fmt::Write;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::{Duration, SystemTime};

use codemap_db::SCHEMA_VERSION;
use codemap_index::is_alive;
use sha2::{Digest, Sha256};

const FOLDER: &str = "audit-cache";
const MAX_ENTRIES: usize = 5;
const MAX_BYTES: u64 = 500 * 1024 * 1024;
/// A run without a readable number counts as stopped after this time.
const MAX_AGE_UNFINISHED: Duration = Duration::from_mins(10);
/// Of what is in such a folder.
const LAYOUT: &str = "5";
const UNFINISHED: &str = ".tmp.";

pub(super) fn folder(state_dir: &Path) -> PathBuf {
    state_dir.join(FOLDER)
}

fn start_of_names() -> String {
    format!("v{SCHEMA_VERSION}.{LAYOUT}-")
}

/// `identity` holds all that decides what the index of one commit looks like.
pub(super) fn entry(state_dir: &Path, sha: &str, identity: &str) -> PathBuf {
    folder(state_dir).join(format!("{}{sha}-{}", start_of_names(), short_hash(identity)))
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
        Self { path: folder(state_dir).join(name), is_kept: false }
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
            remove(&self.path);
        }
    }
}

/// What stays is removed by a later run.
pub(super) fn remove(path: &Path) {
    drop(match fs::symlink_metadata(path) {
        Ok(found) if found.is_dir() => fs::remove_dir_all(path),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        _ => fs::remove_file(path),
    });
}

struct Entry {
    path: PathBuf,
    modified: SystemTime,
    size: u64,
}

/// Deletes what a stopped run or another version left, and the oldest indexes
/// if there are too many. `kept` stays in any case.
pub fn tidy_cache(state_dir: &Path, kept: Option<&Path>) {
    let Ok(found) = fs::read_dir(folder(state_dir)) else { return };
    let mut entries = Vec::new();
    for found in found.flatten() {
        let path = found.path();
        let Ok(state) = fs::metadata(&path) else { continue };
        if kept == Some(&*path) {
            continue;
        }
        let modified = state.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let name = found.file_name();
        let name = name.to_string_lossy();
        if let Some(run) = name.strip_prefix(UNFINISHED) {
            let program = run.split('.').nth(1).and_then(|number| number.parse().ok());
            let is_stopped = program.is_some_and(|number| !is_alive(number));
            if is_stopped || modified.elapsed().is_ok_and(|age| age > MAX_AGE_UNFINISHED) {
                remove(&path);
            }
        } else if !state.is_dir() {
            // Nothing that this cache wrote.
        } else if is_of_a_version(&name) && !name.starts_with(&start_of_names()) {
            remove(&path);
        } else {
            entries.push(Entry { size: size_of(&path), path, modified });
        }
    }
    entries.sort_by_key(|entry| entry.modified);
    let mut left = entries.len();
    let mut size: u64 = entries.iter().map(|entry| entry.size).sum();
    for entry in entries {
        if left <= MAX_ENTRIES && size <= MAX_BYTES {
            break;
        }
        remove(&entry.path);
        left -= 1;
        size -= entry.size;
    }
}

/// `v90-…` or `v90.4-…`
fn is_of_a_version(name: &str) -> bool {
    let version = name.strip_prefix('v').and_then(|rest| rest.split_once('-'));
    version.is_some_and(|(version, _)| {
        let is_number = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
        match version.split_once('.') {
            Some((schema, layout)) => is_number(schema) && is_number(layout),
            None => is_number(version),
        }
    })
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
