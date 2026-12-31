//! Imports and exports that only name something. They are no use of it, but they
//! break when somebody deletes it.

use indexmap::IndexSet;
use rusqlite::Connection;
use schemars::JsonSchema;
use serde::Serialize;

use crate::place::Place;
use crate::sql::{is_zero, json, rows};
use crate::words::count;

const PLACES_NAMED: usize = 10;
const STILL_NAMED: &str = include_str!("still_named.sql");

/// Lines that import the target or pass it on, although nothing uses it.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct StillNamed {
    pub lines: usize,
    pub files: usize,
    /// The first ones, such as `src/index.ts:3`.
    pub places: Vec<String>,
    #[serde(skip_serializing_if = "is_zero")]
    pub more_places: usize,
}

impl StillNamed {
    /// `said` are files that the answer names already.
    pub(crate) fn find(
        db: &Connection,
        target_ids: &[i64],
        said: &[&str],
    ) -> rusqlite::Result<Option<Self>> {
        let mut places: Vec<Place> =
            rows(db, STILL_NAMED, [json(target_ids)], |row| Place::read(row, 0))?;
        places.retain(|place| !said.contains(&&*place.file_path));
        if places.is_empty() {
            return Ok(None);
        }
        places.sort_by(Place::compare);
        let files = places.iter().map(|place| &place.file_path).collect::<IndexSet<_>>().len();
        Ok(Some(Self {
            lines: places.len(),
            files,
            places: places.iter().take(PLACES_NAMED).map(Place::to_string).collect(),
            more_places: places.len().saturating_sub(PLACES_NAMED),
        }))
    }

    /// As it stands in the answer.
    pub fn sentence(&self) -> String {
        let first = &self.places[0];
        if self.lines == 1 {
            return format!(
                "1 line still imports it or passes it on, and breaks without it: {first}."
            );
        }
        format!(
            "{} in {} still import it or pass it on, and break without it, first {first}.",
            count(self.lines, "line"),
            count(self.files, "file")
        )
    }
}
