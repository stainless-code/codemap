use std::fmt;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use codemap_db::rusqlite::{Connection, InterruptHandle};

/// Tells the work of one call that nobody waits for it any more.
#[derive(Clone, Default)]
pub(crate) struct Stop(Arc<State>);

#[derive(Default)]
struct State {
    is_set: AtomicBool,
    /// Ends the query that is running
    query: Mutex<Option<InterruptHandle>>,
}

impl fmt::Debug for Stop {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        write!(formatter, "Stop({})", self.is_set())
    }
}

impl Stop {
    pub(crate) fn is_set(&self) -> bool {
        self.0.is_set.load(Ordering::Acquire)
    }

    /// Whether both are the same one.
    pub(crate) fn is(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    pub(crate) fn set(&self) {
        self.0.is_set.store(true, Ordering::Release);
        if let Some(query) = &*self.0.query.lock().unwrap_or_else(PoisonError::into_inner) {
            query.interrupt();
        }
    }

    /// From now on, a query on this connection ends with the call.
    pub(crate) fn ends_queries_of(&self, db: &Connection) {
        let handle = db.get_interrupt_handle();
        *self.0.query.lock().unwrap_or_else(PoisonError::into_inner) = Some(handle);
        if self.is_set() {
            db.get_interrupt_handle().interrupt();
        }
    }
}
