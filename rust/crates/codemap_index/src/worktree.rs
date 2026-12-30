//! The first index of a worktree begins with the one of another worktree.

use std::fs;
use std::path::{Path, PathBuf};

use codemap_db::beside;
use codemap_project::{Config, git, paths};

use crate::copy::{Fit, copy, fit};
use crate::draft::Draft;
use crate::open::open;
use crate::run::Problem;
use crate::session::{Copying, Session};

struct Nearest {
    database: PathBuf,
    fit: Fit,
}

/// Copies an index for a project whose own is missing or not complete, and says
/// so. The copy still has to follow the files: until then it has what somebody
/// wrote in the other worktree. Whoever calls this holds the lock.
pub(crate) fn start(config: &Config, session: &mut Session) -> Option<Draft> {
    if session.copying == Copying::GivenUp {
        return None;
    }
    let Nearest { database, fit } = nearest(config)?;
    let copied = match fit {
        Fit::Misfit(reason) => Err(reason),
        Fit::Changed(_) => draft_from(&database, config).map_err(|problem| problem.about_a_copy()),
    };
    let from = database.display();
    session.note(match &copied {
        Ok(_) => format!("Started from a copy of {from}."),
        Err(reason) => {
            format!("Making a new index. The one in {from} can't be copied: {reason}.")
        }
    });
    if copied.is_ok() {
        session.copying = Copying::Done;
    }
    copied.ok()
}

fn draft_from(database: &Path, config: &Config) -> Result<Draft, Problem> {
    let draft = Draft::new(config)?;
    // It follows the files afterwards, so it may be newer than what was compared.
    let _is_exact = copy(&open(database)?, &draft.config().database, Some(&config.database))?;
    Ok(draft)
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
