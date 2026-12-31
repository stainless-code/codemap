//! What the lists of unused code know about a name, so that `impact` doesn't say less.

use std::fmt;

use rusqlite::{Connection, OptionalExtension};

use crate::Problem;
use crate::possible_calls::{OutsideCaller, Outsider};
use crate::sql::json;

/// The rules of the lists. They are in `codemap_query`, which needs this crate.
pub trait UnusedLists: fmt::Debug {
    /// Why something that no code names may still be used.
    fn doubt(&self, db: &Connection, file: &str, name: &str) -> Result<Option<Doubt>, String>;
}

/// `why` is one of the words of `unimported-exports`.
#[derive(Clone, Debug)]
pub struct Doubt {
    pub why: String,
    pub seen_at: Option<String>,
}

/// The rules for other languages have no reason that `impact` doesn't know.
const ASKED_NAMES: &str = "
  SELECT s.file_path, s.name FROM json_each(?) target
  CROSS JOIN symbols s ON s.id = target.value AND s.scope_local_id = 0
  CROSS JOIN files f ON f.path = s.file_path AND f.language IN ('python', 'go')
  ORDER BY target.key LIMIT 1";

/// Takes much longer than the rest of the answer, so only for a target without any use.
pub(crate) fn find_doubt(
    db: &Connection,
    lists: &dyn UnusedLists,
    target_ids: &[i64],
) -> Result<Option<OutsideCaller>, Problem> {
    let target: Option<(String, String)> = db
        .prepare_cached(ASKED_NAMES)?
        .query_row([json(target_ids)], |row| Ok((row.get(0)?, row.get(1)?)))
        .optional()?;
    let Some((file, name)) = target else { return Ok(None) };
    let doubt = lists.doubt(db, &file, &name).map_err(Problem::Refused)?;
    Ok(doubt.map(|Doubt { why, seen_at }| OutsideCaller {
        name,
        by: Outsider::UnusedLists,
        who: why,
        class: None,
        place: seen_at,
        more: 0,
        is_property: false,
    }))
}
