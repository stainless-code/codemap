//! A new index can begin as a copy of another one, and then follow the files.

use std::path::Path;

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{is_outdated, meta, saved};
use codemap_modules::Fingerprint;
use codemap_project::{Config, Included, Refusal, git};

use crate::run::Problem;
use crate::{changes, coverage, fingerprint, settings};

/// Whether a copy would be a good start.
#[derive(Debug)]
pub(crate) enum Fit {
    /// So many files differ between the two commits.
    Changed(usize),
    /// Why not, for whoever wonders.
    Misfit(String),
}

/// Compares the index at `database` with what the one of `commit` has to be.
/// `folder` is in the repository that has both commits.
pub(crate) fn fit(database: &Path, config: &Config, folder: &Path, commit: &str) -> Fit {
    let compare = || -> Result<Fit, Problem> {
        let db = codemap_db::open_read_only(database)?;
        let misfit = |reason: &str| Ok(Fit::Misfit(reason.to_owned()));
        if let Some(reason) = why_unusable(&db, config)? {
            return misfit(reason);
        }
        let from = meta(&db, "last_indexed_commit")?.unwrap_or_default();
        let Some(changed) = git::changed_between(folder, &from, commit) else {
            return misfit("Git can't compare its commit with this one");
        };
        let included = Included::new(config);
        if changes::is_new_index_faster(&db, changed.iter().filter(|path| included.takes(path)))? {
            let count = changed.len();
            return misfit(&format!("{count} files differ, so a new index is faster"));
        }
        Ok(Fit::Changed(changed.len()))
    };
    compare().unwrap_or_else(|problem| Fit::Misfit(problem.to_string()))
}

/// Why no other index can start with this one, whatever the files say.
pub(crate) fn why_unusable(
    db: &Connection,
    config: &Config,
) -> rusqlite::Result<Option<&'static str>> {
    let is_complete = coverage::state(db)?.is_some_and(|state| state == "full");
    if !is_complete || meta_of(db, "last_indexed_commit")?.is_none() {
        return Ok(Some("it is not complete"));
    }
    if is_outdated(db)? {
        return Ok(Some("another version of codemap made it"));
    }
    let stored = meta(db, "index_fingerprint")?.and_then(|text| text.parse().ok());
    let has_same_settings =
        stored.is_some_and(|stored: Fingerprint| stored.settings == fingerprint::settings(config));
    if !has_same_settings || settings::have_clones_changed(db, config)? {
        return Ok(Some("it was made with other settings"));
    }
    Ok(None)
}

fn meta_of(db: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    if db.table_exists(None, "meta")? { meta(db, key) } else { Ok(None) }
}

/// Copies an index, also while another program writes to it, without what
/// people saved and chose there. The copy gets what they saved in `replaced`, the
/// index whose place it takes.
pub(crate) fn copy(from: &Path, to: &Path, replaced: Option<&Path>) -> Result<(), Problem> {
    let source = codemap_db::open_read_only(from)?;
    source.execute_batch("BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1;")?;
    codemap_db::copy(&source, to)?;
    drop(source);
    let mut copy = codemap_db::open(to)?;
    copy.execute_batch("PRAGMA synchronous = OFF")?;
    let transaction = copy.transaction()?;
    saved::forget(&transaction)?;
    transaction.execute_batch("DELETE FROM meta WHERE key LIKE 'coverage~_last~_%' ESCAPE '~';")?;
    settings::forget(&transaction)?;
    transaction.commit()?;
    if let Some(replaced) = replaced.filter(|path| path.exists()) {
        let lost = saved::take_over(&codemap_db::open_read_only(replaced)?, &mut copy)?;
        if !lost.is_empty() {
            let lost = lost.join(" and ");
            let reason = format!("what is saved in {lost} doesn't fit into the copy");
            return Err(Refusal(reason).into());
        }
    }
    copy.execute_batch("PRAGMA synchronous = NORMAL")?;
    copy.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
    copy.close().map_err(|(_, error)| error)?;
    Ok(())
}
