//! Whether the index still says what the files say.

use std::path::PathBuf;

use codemap_db::meta;
use codemap_db::rusqlite::{self, Connection};
use codemap_disk::noting;
use codemap_modules::{Fingerprint, ResolverInputs};
use codemap_project::{
    Config, GitTree, git, look_at_files_of_git, look_at_folders, look_at_known_settings,
    look_at_settings_of_git,
};
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};

use crate::changes::{self, Changes, Look};
use crate::memory::Moment;
use crate::{fingerprint, now, settings};

#[derive(Debug)]
pub(crate) enum State {
    Current {
        /// `""` without one.
        commit: String,
    },
    /// An update is enough.
    Behind(Box<Snapshot>),
    /// It takes a new index: there is none, or it was made in another way.
    Unusable,
}

/// Why an update isn't possible, or isn't worth it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Unusable {
    /// Another version of codemap wrote the index.
    Outdated,
    /// It was made with other settings, manifests or tsconfigs.
    MadeDifferently,
    /// There is none, or Git doesn't know its commit.
    Unknown,
    /// So many files have changed that reading all is faster.
    TooManyChanges(usize),
}

impl Unusable {
    pub(crate) fn reason(self) -> String {
        match self {
            Self::Outdated => "  Index schema changed, rebuilding...".to_owned(),
            Self::MadeDifferently => "  Full rebuild requested...".to_owned(),
            Self::Unknown => {
                "  No previous index or unknown last commit, doing full rebuild...".to_owned()
            }
            Self::TooManyChanges(count) => {
                format!("  {count} files changed, a full rebuild is faster...")
            }
        }
    }
}

/// The project at one moment, and how the index differs from it.
#[derive(Debug)]
pub(crate) struct Snapshot {
    /// When the look began, in milliseconds since 1970.
    pub(crate) listed_at: i64,
    /// `""` without a commit.
    pub(crate) commit: String,
    pub(crate) inputs: ResolverInputs,
    pub(crate) fingerprint: Fingerprint,
    /// The one of the index.
    pub(crate) stored: Option<Fingerprint>,
    /// The project is in another folder than before.
    pub(crate) is_moved: bool,
    pub(crate) changes: Changes,
}

impl Snapshot {
    /// Whether an answer without the churn would be another one.
    fn is_behind(&self, db: &Connection, config: &Config) -> rusqlite::Result<bool> {
        let Some(stored) = &self.stored else { return Ok(true) };
        let now = &self.fingerprint;
        Ok(self.is_moved
            || self.changes.count() > 0
            || self.changes.import_folders.have_changed()
            || now.boundaries != stored.boundaries
            || now.rules != stored.rules
            || now.entry_files != stored.entry_files
            || now.installed != stored.installed
            || settings::are_configured_anew(db, config)?)
    }
}

/// `config` is the one of [`settings::with_stored`].
///
/// A commit of files that the index already knows changes nothing but the
/// churn, so an answer that doesn't read it needs no update for that.
pub(crate) fn inspect(
    db: &Connection,
    config: &Config,
    needs_churn: bool,
) -> rusqlite::Result<State> {
    inspect_with(db, config, needs_churn, None, None).map(|(state, _)| state)
}

/// `known_tree` is what Git has just said, if nothing has changed since. Then somebody else
/// notes the folders. `earlier` is a look from before. Gives what Git said.
pub(crate) fn inspect_with(
    db: &Connection,
    config: &Config,
    needs_churn: bool,
    known_tree: Option<GitTree>,
    earlier: Option<&Moment>,
) -> rusqlite::Result<(State, Option<GitTree>)> {
    let has_noted = known_tree.is_some();
    // Git works for a while, and names the same folders as before nearly always.
    let guess = earlier.filter(|_| codemap_disk::is_noting() && !has_noted);
    let guess = guess.and_then(|earlier| {
        let closed = &earlier.seen.git.closed;
        Some((closed, earlier.folders(config, closed)?))
    });
    let (folders, looked) = match &guess {
        Some((closed, known)) => codemap_disk::both(
            || Some(noting(|| look_at_folders(config, closed, Some(known))).1),
            || look_with(db, config, known_tree, earlier),
        ),
        None => (None, look_with(db, config, known_tree, earlier)),
    };
    let (Ok(snapshot), tree) = looked? else { return Ok((State::Unusable, None)) };
    let stored = snapshot.stored.as_ref();
    let is_churn_behind = stored.is_none_or(|stored| stored.churn != snapshot.fingerprint.churn);
    let has_new_commit = meta(db, "last_indexed_commit")?.as_ref() != Some(&snapshot.commit);
    if snapshot.is_behind(db, config)? || is_churn_behind && (needs_churn || has_new_commit) {
        Ok((State::Behind(Box::new(snapshot)), tree))
    } else {
        match (folders, &guess) {
            _ if has_noted => {}
            (Some(notes), Some((closed, _))) if closed_in(tree.as_ref()) == Some(closed) => {
                codemap_disk::add(notes);
            }
            _ => note_the_folders(config, tree.as_ref()),
        }
        Ok((State::Current { commit: snapshot.commit }, tree))
    }
}

/// Git opens all folders already, and this does it once more. So it is only for a look
/// that somebody remembers: one that found nothing to do.
fn note_the_folders(config: &Config, tree: Option<&GitTree>) {
    if !codemap_disk::is_noting() {
        return;
    }
    match closed_in(tree) {
        Some(closed) => look_at_folders(config, closed, None),
        None => codemap_disk::doubt(),
    }
}

/// What a later look can go by.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct OfGit {
    /// Folders in which it lists nothing
    pub(crate) closed: Vec<String>,
    /// The files on which its settings depend. Nothing if nobody knows.
    pub(crate) settings: Option<Vec<PathBuf>>,
}

impl OfGit {
    pub(crate) fn from(tree: Option<&GitTree>) -> Self {
        Self {
            closed: closed_in(tree).unwrap_or_default().to_vec(),
            settings: tree.and_then(|tree| tree.settings.clone()),
        }
    }
}

/// The folders in which Git lists nothing. Nothing if it didn't say which.
fn closed_in(tree: Option<&GitTree>) -> Option<&[String]> {
    tree.map_or(Some(&[]), |tree| tree.closed.as_deref())
}

/// Whether the index knows the files and imports as they are now. Settings that
/// only add facts about them may have changed.
pub fn has_current_files(db: &Connection, config: &Config) -> bool {
    look(db, &settings::with_stored(db, config)).is_ok_and(|snapshot| {
        snapshot.is_ok_and(|Snapshot { changes, .. }| {
            changes.count() == 0 && !changes.import_folders.have_changed()
        })
    })
}

pub(crate) fn look(
    db: &Connection,
    config: &Config,
) -> rusqlite::Result<Result<Snapshot, Unusable>> {
    look_with_tree(db, config).map(|(snapshot, _)| snapshot)
}

/// Also what Git said, if it was asked.
pub(crate) fn look_with_tree(
    db: &Connection,
    config: &Config,
) -> rusqlite::Result<(Result<Snapshot, Unusable>, Option<GitTree>)> {
    look_with(db, config, None, None)
}

fn look_with(
    db: &Connection,
    config: &Config,
    known: Option<GitTree>,
    earlier: Option<&Moment>,
) -> rusqlite::Result<(Result<Snapshot, Unusable>, Option<GitTree>)> {
    let unusable = |reason| Ok((Err(reason), None));
    if codemap_db::is_outdated(db)? {
        return unusable(Unusable::Outdated);
    }
    if !db.table_exists(None, "meta")? {
        return unusable(Unusable::Unknown);
    }
    let last_commit = meta(db, "last_indexed_commit")?;
    let stored = meta(db, "index_fingerprint")?.and_then(|text| text.parse::<Fingerprint>().ok());
    let Some(last_commit) = last_commit else { return unusable(Unusable::Unknown) };
    let Some(stored) = stored else { return unusable(Unusable::MadeDifferently) };
    if meta(db, "schema_version")?.is_none() || settings::have_clones_changed(db, config)? {
        return unusable(Unusable::MadeDifferently);
    }

    let listed_at = now();
    let (tree, seen) = if known.is_some() {
        (known, Look::at(db, config))
    } else {
        let (settings, (tree, seen)) = noting_the_rules_of_git(config, earlier, || {
            if last_commit.is_empty() {
                (None, Look::at(db, config))
            } else {
                GitTree::read_beside(config, || Look::at(db, config))
            }
        });
        (tree.map(|tree| GitTree { settings, ..tree }), seen)
    };
    let seen = seen?;
    let without_git = if tree.is_none() { tracked_manifests(db)? } else { FxHashSet::default() };
    let (known_to_git, manifests) = match &tree {
        Some(tree) => (&tree.files, tree.manifests.clone()),
        None => (&without_git, None),
    };
    let commit = tree.as_ref().map_or_else(|| git::head(&config.root), |tree| tree.head.clone());
    let is_moved = is_moved(db, config)?;
    let ((inputs, fingerprint), changes) = codemap_disk::both(
        || fingerprint::read(config, known_to_git, manifests, &commit),
        || changes::find(db, config, tree.as_ref(), seen, is_moved),
    );
    let is_usable = if is_moved {
        stored.settings == fingerprint.settings
    } else {
        stored.extraction == fingerprint.extraction
    };
    if !is_usable {
        return unusable(Unusable::MadeDifferently);
    }
    let Some(changes) = changes? else {
        return unusable(Unusable::Unknown);
    };
    if changes::is_new_index_faster(db, changes.paths())? {
        return unusable(Unusable::TooManyChanges(changes.count()));
    }
    let stored = Some(stored);
    let snapshot = Snapshot { listed_at, commit, inputs, fingerprint, stored, is_moved, changes };
    Ok((Ok(snapshot), tree))
}

/// Git looks at the disk by itself. If somebody notes what this look depends on,
/// that belongs to it.
///
/// Gives the files on which the settings of Git depend, too.
fn noting_the_rules_of_git<T>(
    config: &Config,
    earlier: Option<&Moment>,
    look: impl FnOnce() -> T,
) -> (Option<Vec<PathBuf>>, T) {
    if !codemap_disk::is_noting() {
        return (None, look());
    }
    let root = &config.root;
    look_at_files_of_git(root);
    let (settings, seen) = if let Some(known) = earlier.and_then(Moment::settings_of_git) {
        look_at_known_settings(known);
        let seen = look();
        // Git has read them meanwhile.
        look_at_known_settings(known);
        (Some(known.to_vec()), seen)
    } else {
        codemap_disk::both(|| look_at_settings_of_git(root), look)
    };
    look_at_files_of_git(root);
    (settings, seen)
}

/// Without Git, those that it named last count.
pub(crate) fn tracked_manifests(db: &Connection) -> rusqlite::Result<FxHashSet<String>> {
    let stored = meta(db, "tracked_manifests")?.unwrap_or_default();
    Ok(serde_json::from_str(&stored).unwrap_or_default())
}

pub(crate) fn is_moved(db: &Connection, config: &Config) -> rusqlite::Result<bool> {
    let root = meta(db, "project_root")?;
    Ok(root.is_some_and(|root| root != config.root.to_string_lossy()))
}
