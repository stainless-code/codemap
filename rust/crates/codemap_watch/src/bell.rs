use std::hash::BuildHasher;
use std::path::Path;
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use rustc_hash::{FxBuildHasher, FxHashSet};

/// How long somebody waits before looking.
#[derive(Clone, Copy, Debug)]
pub struct Pace {
    /// Nothing may have changed for this long.
    pub quiet: Duration,
    /// Some files never rest, like a log. Nobody waits longer than this for them.
    pub longest: Duration,
}

impl Pace {
    pub fn after(quiet: Duration) -> Self {
        Self { quiet, longest: Duration::from_secs(2).max(quiet * 4) }
    }
}

/// While Git writes the files of a branch, but not forever: a Git that crashed
/// leaves its lock behind.
const LONGEST_WORK: Duration = Duration::from_secs(20);
const LOOK_AT_WORK: Duration = Duration::from_millis(50);

/// Watchers ring it, and one thread waits for it. It says that something may
/// have changed, and never that nothing has.
#[derive(Debug, Default)]
pub struct Bell {
    state: Mutex<State>,
    has_rung: Condvar,
}

#[derive(Debug, Default)]
struct State {
    /// The first and the last time since somebody looked.
    rung: Option<(Instant, Instant)>,
    /// The hashes of the paths, to count them.
    files: FxHashSet<u64>,
    rests_until: Option<Instant>,
    /// It rings by itself at this time.
    again_at: Option<Instant>,
    end: Option<End>,
}

/// Why nobody rings any more.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum End {
    /// Somebody has no use for it any more.
    Closed,
    Failed(String),
}

impl Bell {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn ring(&self, path: &Path) {
        self.ring_with(Some(FxBuildHasher.hash_one(path)));
    }

    /// When nobody knows what has changed.
    pub fn ring_for_all(&self) {
        self.ring_with(None);
    }

    fn ring_with(&self, file: Option<u64>) {
        let now = Instant::now();
        let mut state = self.state();
        state.files.extend(file);
        let is_first = state.rung.is_none();
        state.rung = Some((state.rung.map_or(now, |(first, _)| first), now));
        drop(state);
        // Whoever waits for silence looks at the clock, not at each ring.
        if is_first {
            self.has_rung.notify_all();
        }
    }

    /// Nobody will ring any more.
    pub(crate) fn fail(&self, reason: String) {
        self.state().end.get_or_insert(End::Failed(reason));
        self.has_rung.notify_all();
    }

    /// Whoever waits, or will, comes back at once.
    pub fn close(&self) {
        self.state().end = Some(End::Closed);
        self.has_rung.notify_all();
    }

    pub fn is_closed(&self) -> bool {
        self.state().end == Some(End::Closed)
    }

    /// How many files have changed since somebody looked, and whether anything
    /// has.
    pub fn pending(&self) -> (usize, bool) {
        let state = self.state();
        (state.files.len(), state.rung.is_some() || state.again_at.is_some())
    }

    /// Waits for a change, and then until all is quiet or it takes too long.
    /// `is_at_work` says that more is about to come.
    pub fn wait(&self, pace: Pace, is_at_work: impl Fn() -> bool) -> Result<(), End> {
        let mut state = self.state();
        loop {
            if let Some(end) = &state.end {
                return Err(end.clone());
            }
            let now = Instant::now();
            let due = state.rung.map(|(first, last)| {
                let due = (last + pace.quiet).min(first + pace.longest);
                let due = state.rests_until.map_or(due, |rest| due.max(rest));
                let waits = due <= now && now < first + LONGEST_WORK && is_at_work();
                if waits { now + LOOK_AT_WORK } else { due }
            });
            let Some(due) = due.into_iter().chain(state.again_at).min() else {
                state = self.has_rung.wait(state).unwrap_or_else(PoisonError::into_inner);
                continue;
            };
            if due <= now {
                state.rung = None;
                state.again_at = None;
                state.files.clear();
                return Ok(());
            }
            state = self
                .has_rung
                .wait_timeout(state, due - now)
                .map_or_else(|poisoned| poisoned.into_inner().0, |(state, _)| state);
        }
    }

    /// After a look that found nothing. Files that don't count can change all
    /// the time, and must not keep the computer busy.
    pub fn rest(&self, time: Duration) {
        self.state().rests_until = Some(Instant::now() + time);
    }

    /// After a look that failed, because what has changed is still unseen. A
    /// change rings earlier.
    pub fn ring_again_after(&self, time: Duration) {
        self.state().again_at = Some(Instant::now() + time);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;

    use super::*;

    const fn ms(millis: u64) -> Duration {
        Duration::from_millis(millis)
    }

    const PACE: Pace = Pace { quiet: ms(60), longest: ms(300) };

    /// Rings `times` times with 20 ms between, but not after the wait. Gives how
    /// long that was. A busy computer sleeps longer, so `quiet` is much longer.
    fn wait_while_it_rings(pace: Pace, times: u32) -> Duration {
        let bell = Bell::default();
        let is_over = AtomicBool::new(false);
        let started = Instant::now();
        bell.ring(Path::new("a"));
        thread::scope(|scope| {
            scope.spawn(|| {
                for _ in (0..times).take_while(|_| !is_over.load(Ordering::Relaxed)) {
                    thread::sleep(ms(20));
                    bell.ring(Path::new("a"));
                }
            });
            bell.wait(pace, || false).unwrap();
            is_over.store(true, Ordering::Relaxed);
            started.elapsed()
        })
    }

    #[test]
    fn many_changes_are_one_look() {
        let pace = Pace { quiet: ms(500), longest: Duration::from_secs(60) };
        let waited = wait_while_it_rings(pace, 5);
        assert!(waited >= ms(600), "{waited:?}");
    }

    #[test]
    fn a_file_that_never_rests_holds_nobody_up() {
        let pace = Pace { quiet: Duration::from_secs(60), longest: ms(1000) };
        let waited = wait_while_it_rings(pace, 200);
        assert!((ms(1000)..pace.quiet).contains(&waited), "{waited:?}");
    }

    #[test]
    fn waits_for_work_and_rests() {
        let bell = Bell::default();
        bell.ring(Path::new("a"));
        let questions = Cell::new(0);
        bell.wait(PACE, || questions.replace(questions.get() + 1) < 3).unwrap();
        assert_eq!(questions.get(), 4);

        let started = Instant::now();
        bell.rest(ms(150));
        bell.ring_for_all();
        bell.wait(PACE, || false).unwrap();
        assert!(started.elapsed() >= ms(150));
    }

    #[test]
    fn rings_again_by_itself_once() {
        let bell = Bell::default();
        let started = Instant::now();
        bell.ring_again_after(ms(100));
        assert_eq!(bell.pending(), (0, true));
        bell.wait(PACE, || false).unwrap();
        assert!(started.elapsed() >= ms(100));
        assert_eq!(bell.pending(), (0, false));

        bell.ring_again_after(Duration::from_secs(60));
        bell.ring(Path::new("a"));
        bell.wait(PACE, || false).unwrap();
        assert!(started.elapsed() < Duration::from_secs(30), "a change rings earlier");
        assert_eq!(bell.pending(), (0, false));
    }

    #[test]
    fn counts_files_until_somebody_looks() {
        let bell = Bell::default();
        assert_eq!(bell.pending(), (0, false));
        for path in ["a", "b", "a"] {
            bell.ring(Path::new(path));
        }
        assert_eq!(bell.pending(), (2, true));
        bell.wait(PACE, || false).unwrap();
        assert_eq!(bell.pending(), (0, false));
        bell.ring_for_all();
        assert_eq!(bell.pending(), (0, true));
        bell.fail("no more".to_owned());
        bell.fail("too late".to_owned());
        assert_eq!(bell.wait(PACE, || false), Err(End::Failed("no more".to_owned())));
    }

    #[test]
    fn whoever_waits_hears_that_it_is_closed() {
        let bell = Bell::default();
        thread::scope(|scope| {
            let waiting = scope.spawn(|| bell.wait(PACE, || false));
            thread::sleep(ms(20));
            bell.close();
            assert_eq!(waiting.join().unwrap(), Err(End::Closed));
        });
        bell.ring(Path::new("a"));
        assert_eq!(bell.wait(PACE, || false), Err(End::Closed));
    }
}
