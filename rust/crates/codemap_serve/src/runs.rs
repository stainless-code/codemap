//! How many index runs a server has going on at once.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// Each run takes all processors for a while. A server for many worktrees must
/// not take the computer from everybody else.
const MOST: usize = 2;

#[derive(Debug, Default)]
pub(crate) struct Runs(Mutex<State>);

#[derive(Debug, Default)]
struct State {
    going_on: usize,
    /// Questions that wait until they may begin one.
    waiting: usize,
}

/// One run. The next may begin when this is dropped.
#[derive(Debug)]
pub(crate) struct Run(Arc<Runs>);

/// A question that waits. No watcher begins a run before it.
#[derive(Debug)]
pub(crate) struct Waiting(Arc<Runs>);

impl Runs {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn begin(self: &Arc<Self>, is_question: bool) -> Option<Run> {
        let mut state = self.state();
        let may_begin = state.going_on < MOST && (is_question || state.waiting == 0);
        state.going_on += usize::from(may_begin);
        drop(state);
        may_begin.then(|| Run(Arc::clone(self)))
    }

    pub(crate) fn wait(self: &Arc<Self>) -> Waiting {
        self.state().waiting += 1;
        Waiting(Arc::clone(self))
    }
}

impl Drop for Run {
    fn drop(&mut self) {
        self.0.state().going_on -= 1;
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.0.state().waiting -= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_question_goes_before_a_watcher() {
        let runs = Arc::new(Runs::default());
        let first = runs.begin(false).unwrap();
        let second = runs.begin(false).unwrap();
        assert!(runs.begin(true).is_none(), "more than two at once");
        let waiting = runs.wait();
        drop(first);
        assert!(runs.begin(false).is_none(), "a question waits");
        let third = runs.begin(true).unwrap();
        drop((waiting, second));
        let fourth = runs.begin(false).unwrap();
        drop((third, fourth));
        assert_eq!(runs.state().going_on, 0);
    }
}
