//! How a server ends: the index run stops, the calls that wait for it give up,
//! the others may answer, and then the program is gone.

use std::process;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError, RwLock};
use std::thread;
use std::time::{Duration, Instant};

use crate::log;
use crate::stop::Stop;

/// How long a call may take to notice that it has to stop.
const LAST_CALLS: Duration = Duration::from_secs(1);
#[cfg(unix)]
const PARENT_LOOK: Duration = Duration::from_secs(2);

#[derive(Debug)]
pub(crate) struct Life {
    /// `codemap mcp`, for the log
    pub(crate) label: &'static str,
    is_ending: AtomicBool,
    /// Somebody else wants it to end too, so nobody waits any more.
    is_urgent: AtomicBool,
    calls: Mutex<Vec<(u64, Stop)>>,
    /// Who changes files of the project holds it for reading.
    writes: RwLock<()>,
}

impl Life {
    pub(crate) fn new(label: &'static str) -> Self {
        Self {
            label,
            is_ending: AtomicBool::new(false),
            is_urgent: AtomicBool::new(false),
            calls: Mutex::default(),
            writes: RwLock::default(),
        }
    }

    pub(crate) fn is_ending(&self) -> bool {
        self.is_ending.load(Ordering::Acquire)
    }

    /// One call, up to its answer. It is told to stop when the server ends.
    pub(crate) fn begin(&self, stop: &Stop) -> Running<'_> {
        Running::start(self, stop.clone())
    }

    /// Runs what must not end in the middle.
    pub(crate) fn writing<T>(&self, write: impl FnOnce() -> T) -> T {
        let held = self.writes.read();
        let written = write();
        drop(held);
        written
    }

    fn calls(&self) -> MutexGuard<'_, Vec<(u64, Stop)>> {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn wait_for_calls(&self, time: Duration, goes_on: impl Fn() -> bool) {
        let until = Instant::now() + time;
        while !self.calls().is_empty() && Instant::now() < until && goes_on() {
            thread::sleep(Duration::from_millis(5));
        }
    }

    /// Ends the program after a client has closed its input. A script does that
    /// and still reads, so its calls finish, with the index they wait for.
    pub(crate) fn finish(&self, reason: &str, patience: Duration, stop_index: impl FnOnce()) {
        self.end_with(reason, || {
            let is_wanted = || !self.is_urgent.load(Ordering::Acquire) && is_output_read();
            self.wait_for_calls(patience, is_wanted);
            stop_index();
        });
    }

    /// Ends the program. `stop_index` ends the run that calls may wait for. The
    /// others have `patience` to answer.
    pub(crate) fn end(&self, reason: &str, patience: Duration, stop_index: impl FnOnce()) {
        self.end_with(reason, || {
            stop_index();
            self.wait_for_calls(patience, || true);
        });
    }

    /// Only the first reason counts, a second one makes it urgent.
    fn end_with(&self, reason: &str, last_calls: impl FnOnce()) {
        if self.is_ending.swap(true, Ordering::AcqRel) {
            self.is_urgent.store(true, Ordering::Release);
            return;
        }
        log(format!("{}: {reason}, shutting down...", self.label));
        last_calls();
        for (_, stop) in &*self.calls() {
            stop.set();
        }
        self.wait_for_calls(LAST_CALLS, || true);
        let _no_writes = self.writes.write();
        leave();
    }
}

/// Whether the other end of the output is still open.
#[cfg(unix)]
fn is_output_read() -> bool {
    use rustix::event::{PollFd, PollFlags, Timespec, poll};
    let output = std::io::stdout();
    let mut output = [PollFd::new(&output, PollFlags::OUT)];
    let is_asked = poll(&mut output, Some(&Timespec::default())).is_ok();
    let gone = PollFlags::ERR | PollFlags::HUP | PollFlags::NVAL;
    !is_asked || !output[0].revents().intersects(gone)
}

/// Windows doesn't say. The last answer notices it.
#[cfg(not(unix))]
const fn is_output_read() -> bool {
    true
}

/// Other threads still wait for something that never comes.
#[expect(clippy::exit, reason = "nothing is left to do")]
pub(crate) fn leave() -> ! {
    process::exit(0)
}

#[must_use]
#[derive(Debug)]
pub(crate) struct Running<'a> {
    life: &'a Life,
    number: u64,
}

impl<'a> Running<'a> {
    fn start(life: &'a Life, stop: Stop) -> Self {
        let mut calls = life.calls();
        let number = calls.last().map_or(0, |(number, _)| number + 1);
        calls.push((number, stop));
        drop(calls);
        Self { life, number }
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.life.calls().retain(|(number, _)| *number != self.number);
    }
}

/// Calls `end` with the name of the signal. A second one ends the program at
/// once, for whoever has no patience.
#[cfg(unix)]
pub(crate) fn on_signal(end: impl FnOnce(&str) + Send + 'static) {
    use signal_hook::consts::{SIGINT, SIGTERM};
    use signal_hook::iterator::Signals;
    use signal_hook::low_level::emulate_default_handler;

    let Ok(mut signals) = Signals::new([SIGINT, SIGTERM]) else { return };
    thread::spawn(move || {
        let mut end = Some(end);
        for signal in &mut signals {
            let name = if signal == SIGINT { "SIGINT" } else { "SIGTERM" };
            match end.take() {
                Some(end) => drop(thread::spawn(move || end(name))),
                None => drop(emulate_default_handler(signal)),
            }
        }
    });
}

/// Windows ends a program at once, and its index run ends with it.
#[cfg(not(unix))]
pub(crate) fn on_signal(_end: impl FnOnce(&str) + Send + 'static) {}

/// The input of a server stays open after the end of the client if another
/// program has it too. So this looks at the client itself.
#[cfg(unix)]
pub(crate) fn on_end_of_parent(end: impl FnOnce() + Send + 'static) {
    let parent = rustix::process::getppid();
    thread::spawn(move || {
        while rustix::process::getppid() == parent {
            thread::sleep(PARENT_LOOK);
        }
        end();
    });
}

#[cfg(not(unix))]
pub(crate) fn on_end_of_parent(_end: impl FnOnce() + Send + 'static) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_call_is_known_while_it_runs() {
        let life = Life::new("test");
        let stop = Stop::default();
        let running = life.begin(&stop);
        drop(life.begin(&Stop::default()));
        assert_eq!(life.calls().len(), 1);
        life.calls()[0].1.set();
        drop(running);
        assert!(stop.is_set());
        assert!(life.calls().is_empty());
    }
}
