//! Reads the whole index while a large update begins to write to it.
//!
//! The rows of one file lie together, but their entries in the indexes by name
//! are all over the file. If the system doesn't have it in memory, an update
//! waits for thousands of small reads, one after the other. Reading all of it in
//! one go is faster, see the numbers in the README.

use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

#[cfg(not(target_os = "freebsd"))]
use sysinfo::{MemoryRefreshKind, System};

/// How many files have to change. One or two edits touch few pages, and nobody
/// wants a whole read after each time that an editor saves.
const FEWEST_FILES: usize = 10;
const PIECE: usize = 1 << 20;

const SAMPLES: u64 = 100;
/// A sample takes 1 µs from memory, and 115 µs from the disk of a Mac.
const FROM_MEMORY: Duration = Duration::from_micros(30);

/// Goes on in the background until it is done or dropped.
pub(crate) struct ReadAhead {
    is_over: Arc<AtomicBool>,
    reader: Option<JoinHandle<()>>,
}

impl ReadAhead {
    /// For an update of this many files. Nothing if it isn't worth it.
    pub(crate) fn start(database: &Path, files: usize) -> Option<Self> {
        if files < FEWEST_FILES {
            return None;
        }
        let is_over = Arc::new(AtomicBool::new(false));
        let ends = Arc::clone(&is_over);
        let database = PathBuf::from(database);
        // The update needs neither the thread nor what it reads.
        let reader = thread::Builder::new()
            .name("codemap-read-ahead".to_owned())
            .spawn(move || drop(read_all(&database, &ends)))
            .ok()?;
        Some(Self { is_over, reader: Some(reader) })
    }
}

impl Drop for ReadAhead {
    fn drop(&mut self) {
        self.is_over.store(true, Ordering::Relaxed);
        if let Some(reader) = self.reader.take() {
            drop(reader.join());
        }
    }
}

fn read_all(database: &Path, is_over: &AtomicBool) -> io::Result<()> {
    let file = File::open(database)?;
    // Never closed on Unix: a program that closes a file loses all locks that it
    // has on it, also those of SQLite. Then another program could remove the log
    // of an update that is going on.
    // <https://sqlite.org/howtocorrupt.html#_posix_advisory_locks_canceled_by_a_separate_thread_doing_close_>
    // Windows keeps the locks, but doesn't rename a folder with an open file.
    #[cfg(unix)]
    let mut file: &File = Box::leak(Box::new(file));
    #[cfg(not(unix))]
    let mut file = &file;
    let size = file.metadata()?.len();
    if is_in_memory(file, size)? || size > free_memory() / 2 {
        return Ok(());
    }
    file.rewind()?;
    let mut piece = vec![0; PIECE];
    while !is_over.load(Ordering::Relaxed) && file.read(&mut piece)? > 0 {}
    Ok(())
}

/// Large reads that bring nothing would only get in the way of the update.
fn is_in_memory(mut file: &File, size: u64) -> io::Result<bool> {
    let mut slow = 0;
    for sample in 0..SAMPLES {
        file.seek(SeekFrom::Start(size / SAMPLES * sample))?;
        let started = Instant::now();
        file.read_exact(&mut [0; 512])?;
        slow += u64::from(started.elapsed() > FROM_MEMORY);
    }
    Ok(slow < SAMPLES / 10)
}

/// What this program could still use, with the files that the system would drop
/// from memory for it. 0 if nobody knows.
#[cfg(not(target_os = "freebsd"))]
fn free_memory() -> u64 {
    let Ok(mut system) = System::new() else { return 0 };
    system.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
    let free = system.total_memory().saturating_sub(system.used_memory());
    // In a container, less than the machine has.
    system
        .cgroup_limits()
        .map_or(free, |limits| free.min(limits.total_memory.saturating_sub(limits.rss)))
}

/// Nobody knows it here, so an update reads nothing ahead.
#[cfg(target_os = "freebsd")]
fn free_memory() -> u64 {
    0
}

#[cfg(test)]
mod tests {
    use codemap_db::rusqlite::Connection;
    use tempfile::TempDir;

    use super::*;

    fn index() -> (TempDir, PathBuf) {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.db");
        let db = codemap_db::open(&path).unwrap();
        codemap_db::create_tables(&db).unwrap();
        db.execute_batch("INSERT INTO meta VALUES ('large', printf('%.1000000c', 'x'));").unwrap();
        (folder, path)
    }

    #[test]
    fn an_edit_or_two_read_nothing_ahead() {
        let (_folder, path) = index();
        assert!(ReadAhead::start(&path, FEWEST_FILES - 1).is_none());
        assert!(ReadAhead::start(&path, FEWEST_FILES).is_some());
    }

    /// Windows renames no folder with an open file in it, such as that of a new
    /// index of a commit.
    #[test]
    fn the_folder_of_the_index_can_move_afterwards() {
        let (folder, path) = index();
        drop(ReadAhead::start(&path, FEWEST_FILES));
        let elsewhere = folder.path().with_extension("moved");
        std::fs::rename(folder.path(), &elsewhere).unwrap();
        std::fs::rename(elsewhere, folder.path()).unwrap();
    }

    /// Without a file, the update says what is wrong.
    #[test]
    fn a_missing_file_is_no_problem() {
        drop(ReadAhead::start(Path::new("no/such/index.db"), FEWEST_FILES));
    }

    #[test]
    fn what_was_just_written_is_in_memory() {
        let (_folder, path) = index();
        let file = File::open(&path).unwrap();
        assert!(is_in_memory(&file, file.metadata().unwrap().len()).unwrap());
    }

    #[test]
    fn some_memory_is_free() {
        assert!(free_memory() > 1 << 20);
    }

    const DATABASE: &str = "CODEMAP_TEST_READ_AHEAD";

    /// The other program of the next test, which has the locks of its own.
    #[test]
    fn another_program_wants_the_whole_file() {
        let Some(path) = std::env::var_os(DATABASE) else { return };
        let other = Connection::open(path).unwrap();
        other.busy_timeout(Duration::ZERO).unwrap();
        // This looks only at the locks of the file itself, not at those beside it.
        other
            .execute_batch("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE")
            .unwrap();
    }

    #[test]
    fn the_locks_of_the_update_stay() {
        let (_folder, path) = index();
        let db = codemap_db::open(&path).unwrap();
        db.execute_batch("BEGIN; SELECT * FROM meta;").unwrap();
        let can_be_taken = || {
            let name = "read_ahead::tests::another_program_wants_the_whole_file";
            let mut other = std::process::Command::new(std::env::current_exe().unwrap());
            let output = other.args(["--exact", name]).env(DATABASE, &path).output().unwrap();
            assert!(String::from_utf8_lossy(&output.stdout).contains("1 test"), "{output:?}");
            output.status.success()
        };
        assert!(!can_be_taken());
        read_all(&path, &AtomicBool::new(false)).unwrap();
        assert!(!can_be_taken());
        drop(db);
        assert!(can_be_taken());
    }
}
