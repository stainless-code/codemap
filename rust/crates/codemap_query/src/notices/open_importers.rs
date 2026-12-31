//! `importers-of-file` has only imports that lead somewhere, and of Go those of all builds.

use codemap_db::rusqlite::{self, Connection};
use codemap_impact::OpenImporters;
use codemap_mentions::note_about_builds;
use codemap_project::Config;

use crate::Question;

pub(super) fn find(
    question: &Question,
    db: &Connection,
    config: &Config,
) -> rusqlite::Result<Vec<String>> {
    let file = question.text("target");
    if question.bundled_id() != "importers-of-file" || file.is_empty() {
        return Ok(Vec::new());
    }
    let open = OpenImporters::of(db, &codemap_index::modules(config), file)?;
    let users: Vec<String> = db
        .prepare(
            "SELECT DISTINCT from_path FROM dependencies WHERE to_path = ? ORDER BY from_path",
        )?
        .query_map([file], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let linked = std::iter::once(file).chain(users.iter().map(String::as_str));
    let builds = if users.is_empty() { None } else { note_about_builds(config, linked) };
    Ok(open.map(|open| open.to_string()).into_iter().chain(builds).collect())
}
