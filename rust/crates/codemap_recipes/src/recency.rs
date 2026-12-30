//! `recipe_recency`: when each recipe ran last, for agents that choose one.

use std::time::{Duration, SystemTime};

use codemap_db::rusqlite::{self, Connection, TransactionBehavior};
use rustc_hash::FxHashMap;
use schemars::JsonSchema;
use serde::Serialize;

/// What is older is forgotten.
const KEPT: Duration = Duration::from_hours(90 * 24);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, JsonSchema, Serialize)]
pub struct Recency {
    /// Milliseconds since 1970.
    pub last_run_at: Option<i64>,
    pub run_count: i64,
}

pub fn record_run(db: &mut Connection, recipe: &str) -> rusqlite::Result<()> {
    record_at(db, recipe, now())
}

fn record_at(db: &mut Connection, recipe: &str, now: i64) -> rusqlite::Result<()> {
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    transaction.execute("DELETE FROM recipe_recency WHERE last_run_at < ?", [now - kept()])?;
    transaction.execute(
        "INSERT INTO recipe_recency (recipe_id, last_run_at, run_count) VALUES (?, ?, 1)
         ON CONFLICT (recipe_id) DO UPDATE SET last_run_at = excluded.last_run_at,
           run_count = recipe_recency.run_count + 1",
        (recipe, now),
    )?;
    transaction.commit()
}

/// By the id of the recipe.
pub fn read_recency(db: &Connection) -> rusqlite::Result<FxHashMap<String, Recency>> {
    db.prepare(
        "SELECT recipe_id, last_run_at, run_count FROM recipe_recency WHERE last_run_at >= ?",
    )?
    .query_map([now() - kept()], |row| {
        Ok((row.get(0)?, Recency { last_run_at: row.get(1)?, run_count: row.get(2)? }))
    })?
    .collect()
}

fn kept() -> i64 {
    i64::try_from(KEPT.as_millis()).unwrap_or(i64::MAX)
}

fn now() -> i64 {
    let passed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
    i64::try_from(passed.as_millis()).unwrap_or(i64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_runs_and_forgets_old_ones() {
        let mut db = Connection::open_in_memory().unwrap();
        codemap_db::create_tables(&db).unwrap();
        let today = now();
        record_at(&mut db, "old", today - kept() - 1).unwrap();
        assert_eq!(read_recency(&db).unwrap().len(), 0);
        record_at(&mut db, "fan-in", today - 5).unwrap();
        record_at(&mut db, "fan-in", today).unwrap();
        let expected = Recency { last_run_at: Some(today), run_count: 2 };
        assert_eq!(
            read_recency(&db).unwrap(),
            FxHashMap::from_iter([("fan-in".to_owned(), expected)])
        );
        let rows: i64 =
            db.query_row("SELECT count(*) FROM recipe_recency", [], |row| row.get(0)).unwrap();
        assert_eq!(rows, 1);
    }
}
