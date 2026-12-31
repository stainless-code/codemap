//! Copied code, for whoever turned that on.

use std::sync::Arc;

use codemap_clones::Found;
use codemap_db::rusqlite::{self, Connection};
use codemap_project::Config;
use codemap_project::config::Clones;

use crate::phases::Phase;
use crate::python::PythonProject;
use crate::read::{Attempt, Wants, read};
use crate::session::Session;

/// What a file held before an update, and its language.
pub(crate) struct Text {
    hash: String,
    language: String,
}

/// The texts that these files have now, for [`read_shared`] after the update.
pub(crate) fn texts_of<'a>(
    db: &Connection,
    config: &Config,
    paths: impl Iterator<Item = &'a String>,
) -> rusqlite::Result<Vec<Text>> {
    if !config.clones.enabled {
        return Ok(Vec::new());
    }
    let list = paths.map(String::as_str).collect::<serde_json::Value>().to_string();
    db.prepare(
        "SELECT content_hash, language FROM files WHERE path IN (SELECT value FROM json_each(?))",
    )?
    .query_map([list], |row| Ok(Text { hash: row.get(0)?, language: row.get(1)? }))?
    .collect()
}

/// Files with the same text share its tokens, from the one whose ending fits
/// best. If that one is gone, the others may have none.
pub(crate) fn read_shared(
    db: &Connection,
    config: &Config,
    python: Option<&Arc<PythonProject>>,
    before: &[Text],
) -> rusqlite::Result<()> {
    let wants = &Wants { clone_tokens: true, python: python.cloned(), previews: config.previews };
    let mut others = db.prepare_cached(
        "SELECT path, language <> ?2 FROM files WHERE content_hash = ?1 ORDER BY path",
    )?;
    for Text { hash, language } in before {
        let holders = others
            .query_map([hash, language], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(String, bool)>>>()?;
        if !holders.iter().any(|(_, is_other_language)| *is_other_language) {
            continue;
        }
        db.prepare_cached("DELETE FROM clone_token_streams WHERE content_hash = ?")?
            .execute([hash])?;
        for (path, _) in &holders {
            // One that has changed meanwhile is for the next run.
            if let Ok(content) = read(&config.root, path, Attempt::First, wants)
                && let Some((now, tokens)) = &content.clone_tokens
                && now == hash
            {
                codemap_clones::store_tokens(db, hash, tokens)?;
            }
        }
    }
    Ok(())
}

/// Finds all groups anew. The files and their tokens have to be stored.
pub(crate) fn find(
    db: &Connection,
    config: &Clones,
    session: &mut Session,
) -> rusqlite::Result<()> {
    if !config.enabled {
        return Ok(());
    }
    session.phases.enter(Phase::Clones);
    let Clones { min_tokens, mode, .. } = config;
    let Found { groups, instances } = codemap_clones::find_copies(db, *min_tokens)?;
    session.detail(format!(
        "[clones] {groups} groups / {instances} instances (mode={mode}, min_tokens={min_tokens})"
    ));
    Ok(())
}
