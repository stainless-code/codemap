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
    failure: Option<String>,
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
        self.state().failure.get_or_insert(reason);
        self.has_rung.notify_all();
    }

    /// How many files have changed since somebody looked, and whether anything
    /// has.
    pub fn pending(&self) -> (usize, bool) {
        let state = self.state();
        (state.files.len(), state.rung.is_some())
    }

    /// Waits for a change, and then until all is quiet or it takes too long.
    /// `is_at_work` says that more is about to come. The error is why nobody
    /// watches any more.
    pub fn wait(&self, pace: Pace, is_at_work: impl Fn() -> bool) -> Result<(), String> {
        let mut state = self.state();
        loop {
            if let Some(reason) = &state.failure {
                return Err(reason.clone());
            }
            let Some((first, last)) = state.rung else {
                state = self.has_rung.wait(state).unwrap_or_else(PoisonError::into_inner);
                continue;
            };
            let now = Instant::now();
            let mut due = (last + pace.quiet).min(first + pace.longest);
            due = state.rests_until.map_or(due, |rest| due.max(rest));
            if due <= now && now < first + LONGEST_WORK && is_at_work() {
                due = now + LOOK_AT_WORK;
            }
            if due <= now {
                state.rung = None;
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
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::sync::Arc;
    use std::thread;

    use super::*;

    const fn ms(millis: u64) -> Duration {
        Duration::from_millis(millis)
    }

    const PACE: Pace = Pace { quiet: ms(60), longest: ms(300) };

    /// Rings `times` times with 20 ms between, and gives how long the wait was. On
    /// a busy machine the 20 ms can be much more.
    fn wait_while_it_rings(times: u32, pace: Pace) -> Duration {
        let bell = Arc::new(Bell::default());
        let ringing = Arc::clone(&bell);
        let started = Instant::now();
        let rings = thread::spawn(move || {
            for _ in 0..times {
                ringing.ring(Path::new("a"));
                thread::sleep(ms(20));
            }
        });
        bell.wait(pace, || false).unwrap();
        let waited = started.elapsed();
        rings.join().unwrap();
        waited
    }

    #[test]
    fn many_changes_are_one_look() {
        let waited = wait_while_it_rings(4, Pace { quiet: ms(500), longest: ms(10_000) });
        assert!((ms(560)..ms(10_000)).contains(&waited), "{waited:?}");
    }

    #[test]
    fn a_file_that_never_rests_holds_nobody_up() {
        let waited = wait_while_it_rings(40, Pace { quiet: ms(10_000), longest: ms(300) });
        assert!((ms(300)..ms(10_000)).contains(&waited), "{waited:?}");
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
        assert_eq!(bell.wait(PACE, || false), Err("no more".to_owned()));
    }
}
