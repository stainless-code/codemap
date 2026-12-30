use codemap_db::rusqlite::Connection;
use codemap_index::{Freshness, Line, Need, Opened, open_current};
use codemap_project::{Config, Refusal};

use crate::output::note;

/// The index for an answer, up to date unless nobody wants that. It can only be
/// read, and shows one moment. The notes about it go to stderr.
pub(crate) fn open_index(config: &Config, need: &Need) -> Result<Connection, Refusal> {
    let Opened { db, freshness } = open_current(config, need, &mut |line| {
        if let Line::Note(line) = line {
            note(line);
        }
    })
    .map_err(|problem| Refusal(problem.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    Ok(db)
}
