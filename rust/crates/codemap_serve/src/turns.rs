use std::collections::VecDeque;
use std::fmt;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;

type Work = Box<dyn FnOnce() + Send>;

/// Does what it is given in this order, but only so much at once. The rest
/// waits, and costs no thread.
pub(crate) struct Turns {
    most: usize,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    waiting: VecDeque<Work>,
    threads: usize,
}

impl fmt::Debug for Turns {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.debug_struct("Turns").field("most", &self.most).finish_non_exhaustive()
    }
}

impl Turns {
    pub(crate) fn new(most: usize) -> Self {
        Self { most, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// How many have no thread yet.
    pub(crate) fn waiting(&self) -> usize {
        self.state().waiting.len()
    }

    /// `work` must not panic, or its thread is lost.
    pub(crate) fn give(&'static self, work: impl FnOnce() + Send + 'static) {
        let mut state = self.state();
        state.waiting.push_back(Box::new(work));
        if state.threads == self.most {
            return;
        }
        state.threads += 1;
        drop(state);
        if thread::Builder::new().spawn(|| self.work()).is_err() {
            // The system has no thread left, so this one does it.
            self.work();
        }
    }

    /// Until nobody waits any more.
    fn work(&self) {
        loop {
            let mut state = self.state();
            let Some(work) = state.waiting.pop_front() else {
                state.threads -= 1;
                return;
            };
            drop(state);
            work();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::mpsc;
    use std::time::Duration;

    use super::*;

    #[test]
    fn only_so_much_at_once_and_the_rest_in_order() {
        let turns: &'static Turns = Box::leak(Box::new(Turns::new(2)));
        let (say, said) = mpsc::channel();
        let gate = Arc::new(Mutex::new(()));
        let closed = gate.lock().unwrap();
        for name in 0..2 {
            let (say, gate) = (say.clone(), Arc::clone(&gate));
            turns.give(move || {
                say.send(name).unwrap();
                drop(gate.lock());
            });
        }
        let mut first = [said.recv().unwrap(), said.recv().unwrap()];
        first.sort_unstable();
        assert_eq!(first, [0, 1]);

        // One thread is free later, so what waits comes one after the other.
        let (free, wait) = mpsc::channel::<()>();
        turns.give(move || wait.recv().unwrap());
        for name in 2..6 {
            let say = say.clone();
            turns.give(move || say.send(name).unwrap());
        }
        assert!(said.recv_timeout(Duration::from_millis(100)).is_err(), "more than two at once");
        assert_eq!(turns.state().threads, 2);
        drop(closed);
        assert_eq!([(); 4].map(|()| said.recv().unwrap()), [2, 3, 4, 5]);
        free.send(()).unwrap();
    }
}
