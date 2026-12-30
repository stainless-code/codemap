use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use codemap_db::rusqlite::{self, Connection};
use codemap_search::text::{Bounds, Most};

/// How many steps SQLite takes between two looks, less than a millisecond.
const STEPS: i32 = 10_000;

/// Tells the work of one call that nobody waits for it any more.
#[derive(Clone, Debug)]
pub(crate) struct Stop {
    is_set: Arc<AtomicBool>,
    /// When the call came in. It may have waited for its turn since.
    pub(crate) since: Instant,
}

impl Default for Stop {
    fn default() -> Self {
        Self { is_set: Arc::default(), since: Instant::now() }
    }
}

impl Stop {
    pub(crate) fn is_set(&self) -> bool {
        self.is_set.load(Ordering::Acquire)
    }

    pub(crate) fn set(&self) {
        self.is_set.store(true, Ordering::Release);
    }

    /// For a text search, which may put this much into its answer.
    pub(crate) fn bounds(&self, most: Most) -> Bounds {
        Bounds { most, stop: Arc::clone(&self.is_set) }
    }

    /// Whether both are the same one.
    pub(crate) fn is(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.is_set, &other.is_set)
    }

    /// From now on, a query on this connection ends with the call. To interrupt
    /// SQLite from outside isn't enough: it forgets that before a query begins.
    pub(crate) fn ends_queries_of(&self, db: &mut Connection) -> rusqlite::Result<()> {
        let stop = self.clone();
        db.progress_handler(STEPS, Some(move || stop.is_set()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ends_a_query_that_begins_too_late() {
        let mut db = Connection::open_in_memory().unwrap();
        let stop = Stop::default();
        stop.ends_queries_of(&mut db).unwrap();
        let count = |sql: &str| db.query_row(sql, [], |row| row.get::<_, i64>(0));
        assert_eq!(count("SELECT 1"), Ok(1));
        stop.set();
        let endless = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n";
        assert!(count(endless).is_err());
    }
}
