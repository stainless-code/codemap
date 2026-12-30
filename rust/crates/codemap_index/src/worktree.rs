//! The first index of a worktree begins with the one of another worktree.

use std::fs;
use std::path::{Path, PathBuf};

use codemap_db::{beside, delete, rusqlite};
use codemap_project::{Config, git, paths};

use crate::copy::{Fit, copy, fit};
use crate::open::open;
use crate::run::Problem;
use crate::session::Session;

struct Nearest {
    database: PathBuf,
    fit: Fit,
}

/// Puts a copy in the place of an index that is missing or not complete, and
/// says so. The copy still has to follow the files. Whoever calls this holds
/// the lock.
pub(crate) fn start(config: &Config, session: &mut Session) -> Result<bool, Problem> {
    if holds_recordings(config)? {
        return Ok(false);
    }
    let Some(Nearest { database, fit }) = nearest(config) else { return Ok(false) };
    let misfit = match fit {
        Fit::Misfit(reason) => Some(reason),
        Fit::Changed(_) => put_in_place(&database, config).err().map(|error| error.to_string()),
    };
    let from = database.display();
    session.note(match &misfit {
        None => format!("Started from a copy of {from}."),
        Some(reason) => {
            format!("Making a new index. The one in {from} can't be copied: {reason}.")
        }
    });
    Ok(misfit.is_none())
}

fn put_in_place(from: &Path, config: &Config) -> Result<(), Problem> {
    let unfinished = beside(&config.database, ".new");
    // It follows the files anyway, so it may be newer than what was looked at.
    let copied = open(from).map_err(Problem::from).and_then(|db| copy(&db, &unfinished));
    let copied = copied.and_then(|_is_exact| {
        delete(&config.database)?;
        Ok(fs::rename(&unfinished, &config.database)?)
    });
    if copied.is_err() {
        // The next run removes what is left.
        drop(delete(&unfinished));
    }
    copied
}

/// What people saved in an index that isn't complete would be lost.
fn holds_recordings(config: &Config) -> rusqlite::Result<bool> {
    if !config.database.exists() {
        return Ok(false);
    }
    let db = codemap_db::open_read_only(&config.database)?;
    if !db.table_exists(None, "query_baselines")? || !db.table_exists(None, "coverage")? {
        return Ok(false);
    }
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM query_baselines) OR EXISTS (SELECT 1 FROM coverage)",
        [],
        |row| row.get(0),
    )
}

/// The one whose commit differs in the fewest files.
fn nearest(config: &Config) -> Option<Nearest> {
    let databases = databases_of_others(config);
    if databases.is_empty() {
        return None;
    }
    let commit = git::head(&config.root);
    let mut nearest: Option<Nearest> = None;
    let mut fewest = usize::MAX;
    for database in databases {
        let fit = fit(&database, config, &config.root, &commit);
        let count = if let Fit::Changed(count) = fit { count } else { usize::MAX };
        if nearest.is_none() || count < fewest {
            nearest = Some(Nearest { database, fit });
            fewest = count;
        }
        if fewest == 0 {
            break;
        }
    }
    nearest
}

/// In the other worktrees, at the same place as the one of this project.
fn databases_of_others(config: &Config) -> Vec<PathBuf> {
    let Some(own_top) = git::find_top(&config.root) else { return Vec::new() };
    let own_top = paths::canonical(&own_top);
    let project = config.root.strip_prefix(&own_top).ok();
    let place = config.database.strip_prefix(&config.root).ok();
    let (Some(project), Some(place)) = (project, place) else { return Vec::new() };
    let listed = git::ask(&config.root, &["worktree", "list", "--porcelain"]).unwrap_or_default();
    listed
        .split('\n')
        .filter_map(|line| line.strip_prefix("worktree "))
        .map(|top| paths::canonical(Path::new(top)))
        .filter(|top| *top != own_top)
        .map(|top| (top.join(project).join(place), top))
        .filter(|(database, top)| is_own_index_in(top, database))
        .map(|(database, _)| database)
        .collect()
}

/// Follows no link out of the worktree, and takes nothing of another user.
fn is_own_index_in(top: &Path, database: &Path) -> bool {
    database.exists()
        && paths::canonical(database).starts_with(top)
        && ["", "-wal", "-shm"].iter().all(|end| is_own_plain_file(&beside(database, end)))
}

/// Also if there is none.
fn is_own_plain_file(path: &Path) -> bool {
    fs::symlink_metadata(path).map_or(true, |found| found.is_file() && is_own(&found))
}

#[cfg(unix)]
fn is_own(found: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    found.uid() == rustix::process::getuid().as_raw()
}

#[cfg(not(unix))]
fn is_own(_: &fs::Metadata) -> bool {
    true
}
