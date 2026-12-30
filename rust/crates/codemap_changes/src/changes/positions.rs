use codemap_db::rusqlite::{self, Connection};
use rustc_hash::FxHashMap;

use crate::sql::rows;

/// How many of the project's functions outside of tests have a smaller value,
/// in percent.
pub(crate) struct Positions(FxHashMap<(Measure, i64), Option<f64>>);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Measure {
    Lines,
    Complexity,
}

impl Positions {
    pub(crate) fn read(db: &Connection) -> rusqlite::Result<Self> {
        let positions = rows(db, include_str!("positions.sql"), [], |row| {
            let measure = if row.get(0)? { Measure::Lines } else { Measure::Complexity };
            Ok(((measure, row.get(1)?), row.get(2)?))
        })?;
        Ok(Self(positions.into_iter().collect()))
    }

    pub(crate) fn of(&self, measure: Measure, value: Option<i64>) -> Option<f64> {
        self.0.get(&(measure, value?)).copied().flatten()
    }
}
