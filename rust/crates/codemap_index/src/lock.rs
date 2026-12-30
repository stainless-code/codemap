use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::thread;
use std::time::{Duration, Instant};

use codemap_project::{Refusal, state};
use codemap_text::js;
use serde::{Deserialize, Serialize};

use crate::{Line, now};

const LOCK: &str = "index.lock";
/// After this time a run counts as gone, even if another program has its number.
const MAX_AGE: i64 = 4 * 60 * 60 * 1000;
/// A lock is written right after it is created, so an empty one is left over.
const MAX_AGE_UNREADABLE: i64 = 5000;
/// How long an answer waits for another run.
const MAX_WAIT: Duration = Duration::from_secs(30);
/// How long somebody else may need to remove a lock.
const MAX_REMOVAL: Duration = Duration::from_secs(1);

/// Only one run at a time writes to an index. The TypeScript version reads and
/// writes the same file.
#[derive(Debug)]
pub struct Lock {
    path: PathBuf,
    content: Content,
    /// Another program had it first, also one that was dead.
    pub(crate) has_waited: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Content {
    pid: u32,
    started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    files: Option<Progress>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Progress {
    done: usize,
    total: usize,
}

/// The run that a program is doing right now.
#[derive(Debug)]
pub struct Running {
    pub seconds: i64,
    /// How many of the files are read, once they are counted
    pub files: Option<(usize, usize)>,
}

impl Running {
    pub fn find(state_dir: &Path) -> Option<Self> {
        let content = Content::read(&state_dir.join(LOCK)).filter(|content| !content.is_stale())?;
        let started = js::milliseconds(&content.started_at)?;
        let files = content.files.map(|Progress { done, total }| (done, total));
        Some(Self { seconds: (now() - started + 500) / 1000, files })
    }

    /// Deletes the lock of a run that was stopped from outside.
    pub fn forget(state_dir: &Path, pid: u32) {
        let is_its = |held: Option<&Content>| held.is_some_and(|held| held.pid == pid);
        // The next run removes what is left.
        drop(remove_if(&state_dir.join(LOCK), is_its));
    }
}

enum Failure {
    /// Another run has it.
    Held {
        by: String,
    },
    NotWritable(Refusal),
}

impl Lock {
    /// For an answer, which rather waits than fails.
    pub(crate) fn wait(state_dir: &Path, report: &mut dyn FnMut(Line)) -> Result<Self, Refusal> {
        let ends_at = Instant::now() + MAX_WAIT;
        let mut pause = Duration::from_millis(20);
        let mut has_waited = false;
        loop {
            match Self::try_acquire(state_dir, report) {
                Ok(mut lock) => {
                    lock.has_waited |= has_waited;
                    return Ok(lock);
                }
                Err(Failure::NotWritable(refusal)) => return Err(refusal),
                Err(Failure::Held { .. }) => has_waited = true,
            }
            let left = ends_at.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(Refusal(format!(
                    "Timed out waiting for the index lock after {} ms. Retry after the other index run finishes.",
                    MAX_WAIT.as_millis()
                )));
            }
            thread::sleep(pause.min(left));
            pause = (pause * 2).min(Duration::from_millis(250));
        }
    }

    pub fn acquire(state_dir: &Path, report: &mut dyn FnMut(Line)) -> Result<Self, Refusal> {
        Self::try_acquire(state_dir, report).map_err(|failure| match failure {
            Failure::NotWritable(refusal) => refusal,
            Failure::Held { by } => Refusal(format!(
                "Index already running (lock held by pid {by}). Wait for it to finish or run `codemap unlock` if the process died."
            )),
        })
    }

    /// `codemap unlock`: removes what a stopped run left. `false` if there is
    /// nothing. With `is_forced`, the run may still be going on.
    pub fn remove(state_dir: &Path, is_forced: bool) -> Result<bool, Refusal> {
        let mut runs = None;
        let removed = remove_if(&state_dir.join(LOCK), |held| {
            runs = held.filter(|held| !is_forced && !held.is_stale()).map(|held| held.pid);
            runs.is_none()
        });
        if let Some(pid) = runs {
            return Err(Refusal(format!(
                "Index lock held by live pid {pid}. Use `codemap unlock --force` to remove anyway."
            )));
        }
        removed.map_err(|error| match error.kind() {
            ErrorKind::InvalidData => Refusal(format!(
                "codemap: {} is not a lock of codemap, so it stays. Move it to another place, or choose another folder with `--state-dir`.",
                state_dir.join(LOCK).display()
            )),
            _ => state::cannot_write(state_dir, &error),
        })
    }

    fn try_acquire(state_dir: &Path, report: &mut dyn FnMut(Line)) -> Result<Self, Failure> {
        let path = state_dir.join(LOCK);
        let content = Content { pid: process::id(), started_at: js::iso_time(now()), files: None };
        let not_writable = |error| Failure::NotWritable(state::cannot_write(state_dir, &error));
        fs::create_dir_all(state_dir).map_err(not_writable)?;
        let mut lock = Self { path, content, has_waited: false };
        let Err(error) = lock.create() else { return Ok(lock) };
        if error.kind() != ErrorKind::AlreadyExists {
            return Err(not_writable(error));
        }
        let holder = lock.read();
        let pid = holder.as_ref().map_or_else(|| "unknown".to_owned(), |held| held.pid.to_string());
        let is_dead = |held: Option<&Content>| {
            held.map_or_else(|| is_left_over(&lock.path), Content::is_stale)
        };
        if is_dead(holder.as_ref()) && remove_if(&lock.path, is_dead).is_ok_and(|removed| removed) {
            report(Line::Note(format!("[codemap] removing stale index lock (pid {pid})")));
            if lock.create().is_ok() {
                lock.has_waited = true;
                return Ok(lock);
            }
        }
        // Not ours, so it must not be deleted when this one is dropped.
        lock.content.pid = 0;
        Err(Failure::Held { by: pid })
    }

    /// Others show it while they wait.
    pub fn report_progress(&mut self, done: usize, total: usize) {
        if self.read().is_none_or(|current| current.pid != self.content.pid) {
            return;
        }
        self.content.files = Some(Progress { done, total });
        // It is only for people who wait.
        drop(state::write_own(&self.path, &self.text()));
    }

    fn create(&self) -> std::io::Result<()> {
        File::create_new(&self.path)?.write_all(self.text().as_bytes())
    }

    fn text(&self) -> String {
        let json = serde_json::to_string(&self.content).expect("plain values");
        format!("{json}\n")
    }

    fn read(&self) -> Option<Content> {
        Content::read(&self.path)
    }
}

/// Whether nobody will write into this empty lock any more.
fn is_left_over(lock: &Path) -> bool {
    if state::is_link(lock) {
        return true;
    }
    let written = fs::metadata(lock).and_then(|found| found.modified());
    written.is_ok_and(|written| {
        written
            .elapsed()
            .is_ok_and(|age| age.as_millis() > u128::from(MAX_AGE_UNREADABLE.unsigned_abs()))
    })
}

/// Deletes the lock of another program. `false` if there is none, or `is_wanted`
/// says no. A file that codemap didn't write stays: [`ErrorKind::InvalidData`].
///
/// Between the look and the deletion, somebody else could delete it too and
/// take the lock. That new lock would be gone, and two runs would write at once.
/// So only one program at a time does both.
fn remove_if(lock: &Path, is_wanted: impl FnOnce(Option<&Content>) -> bool) -> io::Result<bool> {
    if fs::symlink_metadata(lock).is_err() {
        return Ok(false);
    }
    let folder = lock.parent().expect("the state folder");
    let ends_at = Instant::now() + MAX_REMOVAL;
    let _alone = loop {
        match alone(folder) {
            Err(_) if Instant::now() < ends_at => thread::sleep(Duration::from_millis(5)),
            alone => break alone?,
        }
    };
    if !is_own(lock) {
        return Err(ErrorKind::InvalidData.into());
    }
    let held = Content::read(lock);
    if !is_wanted(held.as_ref()) {
        return Ok(false);
    }
    if let Some(held) = held {
        drop(fs::remove_file(state::unfinished(lock, held.pid)));
    }
    match fs::remove_file(lock) {
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        removed => removed.map(|()| true),
    }
}

/// One program at a time gets this, and the system takes it back when the
/// program ends. It is the folder itself, so nothing is left over.
#[cfg(unix)]
fn alone(folder: &Path) -> io::Result<File> {
    use std::fs::TryLockError;
    let folder = File::open(folder)?;
    match folder.try_lock() {
        Err(TryLockError::WouldBlock) => Err(ErrorKind::WouldBlock.into()),
        // Some network drives have no such locks, but everything else works.
        Err(TryLockError::Error(_)) | Ok(()) => Ok(folder),
    }
}

/// Windows doesn't lock a folder. This file is gone as soon as it is closed.
#[cfg(not(unix))]
fn alone(folder: &Path) -> io::Result<File> {
    use std::os::windows::fs::OpenOptionsExt;
    const DELETE_ON_CLOSE: u32 = 0x0400_0000;
    let mut options = File::options();
    options.write(true).create(true).truncate(true);
    options.share_mode(0).custom_flags(DELETE_ON_CLOSE).open(folder.join("index.lock.alone"))
}

impl Drop for Lock {
    fn drop(&mut self) {
        if self.read().is_some_and(|current| current.pid == self.content.pid) {
            // The next run removes what is left.
            drop(fs::remove_file(&self.path));
        }
    }
}

impl Content {
    /// What a link leads to says nothing about a run of this project.
    fn read(path: &Path) -> Option<Self> {
        if state::is_link(path) {
            return None;
        }
        serde_json::from_slice(&fs::read(path).ok()?).ok()
    }

    fn is_stale(&self) -> bool {
        // As texts, times in this form have the order of the times.
        !is_alive(self.pid) || self.started_at < js::iso_time(now() - MAX_AGE)
    }
}

/// Whether codemap wrote this lock, perhaps only the start of it. Every version
/// begins with the number of the program.
fn is_own(lock: &Path) -> bool {
    const START: &[u8] = b"{\"pid\"";
    state::is_link(lock)
        || fs::read(lock).map_or(true, |text| text.starts_with(START) || START.starts_with(&text))
}

/// Whether a program with this number is running.
#[cfg(unix)]
pub fn is_alive(pid: u32) -> bool {
    use rustix::io::Errno;
    use rustix::process::{Pid, test_kill_process};
    let pid = i32::try_from(pid).ok().and_then(Pid::from_raw);
    // Every other answer comes from a program that belongs to someone else.
    pid.is_some_and(|pid| test_kill_process(pid) != Err(Errno::SRCH))
}

/// Whether a program with this number is running.
///
/// Each look starts a program, about 50 ms. Whoever waits for another run asks
/// again and again, so "yes" holds for a moment.
#[cfg(not(unix))]
pub fn is_alive(pid: u32) -> bool {
    use std::sync::{Mutex, PoisonError};
    const HOLDS: Duration = Duration::from_millis(250);
    static SEEN: Mutex<Option<(u32, Instant)>> = Mutex::new(None);

    // Windows lists what it does when nothing runs as 0.
    if pid == 0 {
        return false;
    }
    let seen = *SEEN.lock().unwrap_or_else(PoisonError::into_inner);
    if seen.is_some_and(|(seen, at)| seen == pid && at.elapsed() < HOLDS) {
        return true;
    }
    let is_alive = is_listed(pid);
    if is_alive {
        *SEEN.lock().unwrap_or_else(PoisonError::into_inner) = Some((pid, Instant::now()));
    }
    is_alive
}

#[cfg(not(unix))]
fn is_listed(pid: u32) -> bool {
    use codemap_project::program;

    let filter = format!("PID eq {pid}");
    let mut tasklist = program::command("tasklist");
    let listed = tasklist.args(["/NH", "/FO", "CSV", "/FI", &filter]).output();
    // Without an answer the program may still run.
    listed.map_or(true, |listed| {
        String::from_utf8_lossy(&listed.stdout).contains(&format!("\"{pid}\""))
    })
}

#[cfg(test)]
mod tests {
    use std::sync::{Barrier, Mutex};

    use super::*;

    fn acquire(folder: &Path) -> Result<Lock, String> {
        Lock::acquire(folder, &mut |_| {}).map_err(|refusal| refusal.0)
    }

    #[test]
    fn a_second_run_has_to_wait() {
        let folder = tempfile::tempdir().unwrap();
        let mut first = acquire(folder.path()).unwrap();
        first.report_progress(1, 2);

        let refused = acquire(folder.path()).unwrap_err();

        assert!(refused.starts_with("Index already running (lock held by pid "), "{refused}");
        assert!(first.read().is_some(), "the refused run must not delete the lock");
        drop(first);
        assert!(acquire(folder.path()).is_ok());
    }

    fn leave_dead_lock(folder: &Path) {
        let dead = r#"{"pid":999999999,"started_at":"2999-01-01T00:00:00.000Z"}"#;
        fs::write(folder.join(LOCK), dead).unwrap();
    }

    /// Two runs see the same dead lock. The second one must not delete the lock
    /// that the first one has taken meanwhile.
    #[test]
    fn a_lock_cannot_change_hands_between_look_and_deletion() {
        let folder = tempfile::tempdir().unwrap();
        leave_dead_lock(folder.path());

        let mut other = None;
        let removed = remove_if(&folder.path().join(LOCK), |held| {
            other = Some(acquire(folder.path()));
            held.is_some_and(Content::is_stale)
        });

        assert!(removed.unwrap());
        assert!(other.unwrap().is_err(), "the other run would have lost its lock");
        assert!(acquire(folder.path()).is_ok());
    }

    #[test]
    fn a_dead_lock_goes_to_one_of_many() {
        let folder = tempfile::tempdir().unwrap();
        // A round takes about 400 ms there, see `is_alive`.
        let rounds = if cfg!(windows) { 10 } else { 200 };
        for _ in 0..rounds {
            leave_dead_lock(folder.path());
            let start = Barrier::new(6);
            let locks = Mutex::new(Vec::new());
            thread::scope(|scope| {
                for _ in 0..6 {
                    scope.spawn(|| {
                        start.wait();
                        let lock = acquire(folder.path()).ok();
                        locks.lock().unwrap().extend(lock);
                    });
                }
            });
            assert_eq!(locks.into_inner().unwrap().len(), 1);
        }
    }

    #[test]
    fn unlock_removes_what_a_stopped_run_left() {
        let folder = tempfile::tempdir().unwrap();
        let remove = |is_forced| Lock::remove(folder.path(), is_forced).map_err(|error| error.0);
        assert_eq!(remove(false), Ok(false));

        let lock = acquire(folder.path()).unwrap();
        let pid = process::id();
        let refused = format!(
            "Index lock held by live pid {pid}. Use `codemap unlock --force` to remove anyway."
        );
        assert_eq!(remove(false), Err(refused));
        assert_eq!(remove(true), Ok(true));
        drop(lock);

        for left in [r#"{"pid":999999999,"started_at":"2999-01-01T00:00:00.000Z"}"#, "", "{"] {
            fs::write(folder.path().join(LOCK), left).unwrap();
            assert_eq!(remove(false), Ok(true), "{left}");
        }
    }

    #[test]
    fn nothing_is_left_of_a_run_that_was_killed_while_it_reported() {
        let folder = tempfile::tempdir().unwrap();
        let next = state::unfinished(&folder.path().join(LOCK), 999_999_999);
        leave_dead_lock(folder.path());
        fs::write(&next, "{").unwrap();

        drop(acquire(folder.path()).unwrap());

        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 0, "{}", next.display());
    }

    #[test]
    fn knows_which_programs_run() {
        assert!(is_alive(process::id()));
        for gone in [0, 999_999_999, u32::MAX] {
            assert!(!is_alive(gone), "{gone}");
        }
        // It belongs to somebody else.
        #[cfg(unix)]
        assert!(is_alive(1));
    }

    #[test]
    fn notices_that_a_program_has_ended() {
        // It waits for its input.
        let mut other = process::Command::new("sort")
            .stdin(process::Stdio::piped())
            .stdout(process::Stdio::null())
            .spawn()
            .unwrap();
        assert!(is_alive(other.id()));
        other.kill().unwrap();
        other.wait().unwrap();
        let ends_at = Instant::now() + Duration::from_secs(10);
        while is_alive(other.id()) {
            assert!(Instant::now() < ends_at, "it still counts as running");
            thread::sleep(Duration::from_millis(20));
        }
    }

    #[test]
    fn a_lock_without_a_run_is_removed() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.lock");
        let too_old = js::iso_time(now() - MAX_AGE - 1000);
        for left_over in [
            r#"{"pid":999999999,"started_at":"2026-12-30T09:33:47.816Z"}"#.to_owned(),
            format!(r#"{{"pid":{},"started_at":"{too_old}"}}"#, process::id()),
        ] {
            fs::write(&path, left_over).unwrap();
            assert!(acquire(folder.path()).is_ok());
        }
        fs::write(&path, "").unwrap();
        assert!(acquire(folder.path()).is_err(), "it was created just now");
    }
}
