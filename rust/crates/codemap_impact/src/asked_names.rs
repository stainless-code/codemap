//! Lines of Python with a text that may be the name of something: `getattr(part, "save")`,
//! `f"on_{event}"`. `codemap_python` reads them, see `asked_names.rs` there.

use rusqlite::Connection;

use crate::place::Place;
use crate::sql::{json, rows};

const PLACES: &str = include_str!("asked_names.sql");

/// What a text may name.
#[derive(Clone, Debug)]
pub struct Asked<'a> {
    pub name: &'a str,
    /// Nothing for something of a module. Then only `getattr` and the like count, because
    /// the lists of unused code know the other texts.
    pub class: Option<&'a str>,
}

/// The places for each one, in their order.
pub fn find_asked_names(db: &Connection, asked: &[Asked]) -> rusqlite::Result<Vec<Vec<Place>>> {
    let wanted: Vec<_> = asked.iter().map(|one| (one.name, one.class)).collect();
    let mut found = vec![Vec::new(); asked.len()];
    let places: Vec<(usize, Place)> =
        rows(db, PLACES, [json(&wanted)], |row| Ok((row.get(0)?, Place::read(row, 1)?)))?;
    for (at, place) in places {
        found[at].push(place);
    }
    for places in &mut found {
        places.sort_by(Place::compare);
    }
    Ok(found)
}
