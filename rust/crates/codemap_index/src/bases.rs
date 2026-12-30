//! The folder that keeps other commits, with their files and an index for each.
//! `codemap_commits` fills it.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use codemap_db::rusqlite::{self, Connection, OpenFlags};
use codemap_db::{SCHEMA_VERSION, is_damaged};
use codemap_project::state;

use crate::is_alive;

const FOLDER: &str = "audit-cache";
/// Of what is in the folder of a commit.
const LAYOUT: &str = "6";
/// A folder that a run still writes to.
pub const UNFINISHED: &str = ".tmp.";
/// A run without a readable number counts as stopped after this time.
const MAX_AGE_UNFINISHED: Duration = Duration::from_mins(10);

pub fn base_folder(state_dir: &Path) -> PathBuf {
    state_dir.join(FOLDER)
}

pub fn create_base_folder(state_dir: &Path) -> io::Result<()> {
    state::create_own_folder(&base_folder(state_dir))
}

/// How the names of the folders of this version start.
pub fn start_of_base_names() -> String {
    format!("v{SCHEMA_VERSION}.{LAYOUT}-")
}

/// Deletes what stopped runs and other versions of codemap left. They hold the
/// texts of files, so nobody should have to ask for a base first.
///
/// What a program has open stays until a later call.
pub fn remove_old_bases(state_dir: &Path) {
    let folder = base_folder(state_dir);
    if state::remove_link(&folder).is_err() {
        return;
    }
    let Ok(found) = fs::read_dir(folder) else { return };
    for found in found.flatten() {
        let name = found.file_name();
        let name = name.to_string_lossy();
        let path = found.path();
        let is_left = match name.strip_prefix(UNFINISHED) {
            Some(run) => is_stopped(run, &path),
            None => is_of_another_version(&name) && path.is_dir() && !is_in_use(&path),
        };
        if is_left {
            remove_base(&path);
        }
    }
}

/// For somebody who has met damage in an index that may be one of these. Reads
/// all of them.
pub(crate) fn remove_damaged_bases(state_dir: &Path) {
    let Ok(found) = fs::read_dir(base_folder(state_dir)) else { return };
    for found in found.flatten() {
        let is_own = found.file_name().to_string_lossy().starts_with(&start_of_base_names());
        if is_own && is_damaged(&found.path().join(state::DATABASE)) {
            remove_base(&found.path());
        }
    }
}

/// What stays is removed by a later run.
pub fn remove_base(path: &Path) {
    drop(match fs::symlink_metadata(path) {
        Ok(found) if found.is_dir() => fs::remove_dir_all(path),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        _ => fs::remove_file(path),
    });
}

/// `run` is `<commit>.<number of the program>.…`
fn is_stopped(run: &str, path: &Path) -> bool {
    let program = run.split('.').nth(1).and_then(|number| number.parse().ok());
    let is_old = || {
        let modified = fs::metadata(path).and_then(|found| found.modified());
        modified
            .unwrap_or(SystemTime::UNIX_EPOCH)
            .elapsed()
            .is_ok_and(|age| age > MAX_AGE_UNFINISHED)
    };
    program.is_some_and(|number| !is_alive(number)) || is_old()
}

/// `v90-…`, `v90.4-…`, or only the commit.
fn is_of_another_version(name: &str) -> bool {
    if name.starts_with(&start_of_base_names()) {
        return false;
    }
    let is_number = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let version = name.strip_prefix('v').and_then(|rest| rest.split_once('-'));
    let has_version = version.is_some_and(|(version, _)| match version.split_once('.') {
        Some((schema, layout)) => is_number(schema) && is_number(layout),
        None => is_number(version),
    });
    has_version || name.len() == 40 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Whether a program has the index in this folder open.
fn is_in_use(base: &Path) -> bool {
    // The first layouts had it among the files of the project.
    let database = base.join("index.db");
    if database.exists() {
        return is_open(&database).unwrap_or(false);
    }
    let mut folders = vec![base.to_owned()];
    while let Some(folder) = folders.pop() {
        let database = folder.join(".codemap").join("index.db");
        if database.exists() {
            return is_open(&database).unwrap_or(false);
        }
        // Links lead into the project.
        let entries = fs::read_dir(&folder).into_iter().flatten().flatten();
        let inner = entries.filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()));
        folders.extend(inner.map(|entry| entry.path()));
    }
    false
}

/// SQLite leaves its log only if nobody else has the file open.
fn is_open(database: &Path) -> rusqlite::Result<bool> {
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    db.busy_timeout(Duration::ZERO)?;
    match db.query_row("PRAGMA journal_mode = DELETE", [], |row| row.get::<_, String>(0)) {
        Ok(mode) => Ok(mode == "wal"),
        Err(error) => match error.sqlite_error_code() {
            Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
                Ok(true)
            }
            _ => Err(error),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn left_in(state_dir: &Path) -> Vec<String> {
        let entries = fs::read_dir(base_folder(state_dir)).unwrap().flatten();
        let mut names: Vec<_> =
            entries.map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort_unstable();
        names
    }

    #[test]
    fn only_what_nobody_uses_is_removed() {
        let state = tempfile::tempdir().unwrap();
        let commit = "a".repeat(40);
        let own = format!("{}{commit}", start_of_base_names());
        let running = format!("{UNFINISHED}{commit}.{}.1.0", std::process::id());
        let kept = [own.as_str(), running.as_str(), "index.db.new", "my-notes"];
        let old = format!("v53.4-{commit}");
        let stopped = format!("{UNFINISHED}{commit}.999999999.1.0");
        for name in kept.into_iter().chain([&*old, &*stopped, &*commit, &*format!("v1-{commit}")]) {
            let folder = base_folder(state.path()).join(name).join("packages/app/.codemap");
            fs::create_dir_all(folder).unwrap();
        }
        remove_old_bases(state.path());
        let mut kept = kept.map(str::to_owned);
        kept.sort_unstable();
        assert_eq!(left_in(state.path()), kept);
    }

    #[test]
    fn a_base_that_is_read_stays_for_now() {
        let state = tempfile::tempdir().unwrap();
        let name = format!("v53.4-{}", "a".repeat(40));
        let folder = base_folder(state.path()).join(&name).join("packages/app/.codemap");
        fs::create_dir_all(&folder).unwrap();
        let database = folder.join("index.db");
        codemap_db::open(&database).unwrap().execute_batch("CREATE TABLE t (a)").unwrap();

        let reader = codemap_db::open_read_only(&database).unwrap();
        remove_old_bases(state.path());
        assert_eq!(left_in(state.path()), [name]);
        let count: i64 = reader.query_row("SELECT count(*) FROM t", [], |row| row.get(0)).unwrap();
        assert_eq!(count, 0);

        drop(reader);
        remove_old_bases(state.path());
        assert_eq!(left_in(state.path()), <[&str; 0]>::default());
    }
}
