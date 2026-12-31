//! `importers-of-file` has only imports that lead somewhere.

use codemap_db::rusqlite::{self, Connection};
use codemap_impact::OpenImporters;
use codemap_project::Config;

use crate::Question;

pub(super) fn find(
    question: &Question,
    db: &Connection,
    config: &Config,
) -> rusqlite::Result<Option<String>> {
    let file = question.text("target");
    if question.bundled_id() != "importers-of-file" || file.is_empty() {
        return Ok(None);
    }
    let open = OpenImporters::of(db, &codemap_index::modules(config), file)?;
    Ok(open.map(|open| open.to_string()))
}
