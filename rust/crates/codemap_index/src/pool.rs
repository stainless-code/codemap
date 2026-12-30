//! Reads many files at once and hands them over in order.

use std::any::Any;
use std::collections::BTreeMap;
use std::io;
use std::panic::{self, AssertUnwindSafe};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

const THREAD_NAME: &str = "codemap-read";
/// For parsers that go one call deeper with each bracket. Only what is used
/// takes memory.
const STACK: usize = 128 * 1024 * 1024;
/// How many files may wait for the one that writes. More take more memory.
const MAX_AHEAD: usize = 256;

pub(crate) enum Finished<T> {
    Read(T),
    /// The parser panicked, with this message.
    Crashed(String),
    TimedOut(Duration),
}

/// What each thread does with the file at an index.
pub(crate) trait Work: Send + Sync + 'static {
    type Output: Send + 'static;
    fn time_limit(&self, index: usize) -> Duration;
    fn read(&self, index: usize) -> Self::Output;
}

pub(crate) struct Pool<W: Work> {
    shared: Arc<Shared<W>>,
    next: usize,
}

struct Shared<W: Work> {
    work: Arc<W>,
    total: usize,
    state: Mutex<State<W::Output>>,
    changed: Condvar,
}

struct State<T> {
    next: usize,
    /// All before this one were handed over.
    handed_over: usize,
    /// When each file that is being read has to be finished.
    running: BTreeMap<usize, (Instant, Duration)>,
    finished: BTreeMap<usize, Finished<T>>,
    is_stopped: bool,
}

impl<W: Work> Pool<W> {
    pub(crate) fn start(work: Arc<W>, total: usize, threads: usize) -> io::Result<Self> {
        hide_panics_of_parsers();
        let state = State {
            next: 0,
            handed_over: 0,
            running: BTreeMap::new(),
            finished: BTreeMap::new(),
            is_stopped: false,
        };
        let shared =
            Arc::new(Shared { work, total, state: Mutex::new(state), changed: Condvar::new() });
        for _ in 0..threads.min(total) {
            start_thread(&shared)?;
        }
        Ok(Self { shared, next: 0 })
    }

    /// The next file, in the order of the indexes.
    pub(crate) fn next(&mut self) -> io::Result<Option<Finished<W::Output>>> {
        if self.next == self.shared.total {
            return Ok(None);
        }
        let mut state = self.shared.lock();
        let finished = loop {
            if let Some(finished) = state.finished.remove(&self.next) {
                break finished;
            }
            let Some((ends_at, limit)) = state.running.get(&self.next).copied() else {
                state = self.shared.wait(state);
                continue;
            };
            let left = ends_at.saturating_duration_since(Instant::now());
            if left.is_zero() {
                // Nothing can stop a thread. It ends with the program, or when
                // it is done, and another one takes its place.
                state.running.remove(&self.next);
                start_thread(&self.shared)?;
                break Finished::TimedOut(limit);
            }
            state = self
                .shared
                .changed
                .wait_timeout(state, left)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        };
        self.next += 1;
        state.handed_over = self.next;
        drop(state);
        self.shared.changed.notify_all();
        Ok(Some(finished))
    }
}

impl<W: Work> Drop for Pool<W> {
    fn drop(&mut self) {
        self.shared.lock().is_stopped = true;
        self.shared.changed.notify_all();
    }
}

impl<W: Work> Shared<W> {
    /// No thread panics while it holds the lock.
    fn lock(&self) -> MutexGuard<'_, State<W::Output>> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn wait<'a>(
        &self,
        state: MutexGuard<'a, State<W::Output>>,
    ) -> MutexGuard<'a, State<W::Output>> {
        self.changed.wait(state).unwrap_or_else(PoisonError::into_inner)
    }

    fn read_files(&self) {
        while let Some(index) = self.take() {
            let limit = self.work.time_limit(index);
            self.lock().running.insert(index, (Instant::now() + limit, limit));
            self.changed.notify_all();
            // A parser of others may panic on a strange file. The work only
            // reads, so nothing is left half done.
            let read = panic::catch_unwind(AssertUnwindSafe(|| self.work.read(index)));
            let finished = match read {
                Ok(output) => Finished::Read(output),
                Err(payload) => Finished::Crashed(message_of(payload.as_ref())),
            };
            let mut state = self.lock();
            if state.running.remove(&index).is_none() {
                // It took too long, and another thread has taken this place.
                return;
            }
            state.finished.insert(index, finished);
            drop(state);
            self.changed.notify_all();
        }
    }

    fn take(&self) -> Option<usize> {
        let mut state = self.lock();
        loop {
            if state.is_stopped || state.next == self.total {
                return None;
            }
            if state.next < state.handed_over + MAX_AHEAD {
                state.next += 1;
                return Some(state.next - 1);
            }
            state = self.wait(state);
        }
    }
}

fn start_thread<W: Work>(shared: &Arc<Shared<W>>) -> io::Result<()> {
    let shared = Arc::clone(shared);
    thread::Builder::new()
        .name(THREAD_NAME.to_owned())
        .stack_size(STACK)
        .spawn(move || shared.read_files())
        .map(drop)
}

/// They are reported with the file that caused them.
fn hide_panics_of_parsers() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let show = panic::take_hook();
        panic::set_hook(Box::new(move |info| {
            if thread::current().name() != Some(THREAD_NAME) {
                show(info);
            }
        }));
    });
}

fn message_of(payload: &(dyn Any + Send)) -> String {
    let text = payload.downcast_ref::<&str>().map(|text| (*text).to_owned());
    text.or_else(|| payload.downcast_ref::<String>().cloned()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Strange;

    impl Work for Strange {
        type Output = usize;

        fn time_limit(&self, _: usize) -> Duration {
            Duration::from_millis(200)
        }

        fn read(&self, index: usize) -> usize {
            match index {
                3 => panic!("a strange file"),
                5 => thread::sleep(Duration::from_secs(60)),
                _ => {}
            }
            index
        }
    }

    #[test]
    fn a_file_that_crashes_or_hangs_does_not_stop_the_others() {
        // One thread: after the hanging file, only a new one can go on.
        let mut pool = Pool::start(Arc::new(Strange), 1000, 1).unwrap();
        for index in 0..1000 {
            match pool.next().unwrap().expect("a file") {
                Finished::Read(read) => assert_eq!(read, index),
                Finished::Crashed(message) => assert_eq!((index, &*message), (3, "a strange file")),
                Finished::TimedOut(_) => assert_eq!(index, 5),
            }
        }
        assert!(pool.next().unwrap().is_none());
    }
}
