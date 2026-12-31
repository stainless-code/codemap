//! Packages that the project gets in another version, because a lock file is
//! another one.

use codemap_commits::ChangedFile;
use codemap_impact::{PackageUpdate, package_updates_between};
use codemap_lockfiles::is_readable;
use codemap_project::git;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::compare::Side;
use super::{ChangedPackage, Problem};

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct UnreadLockfile {
    pub file_path: String,
    /// The end of a sentence, such as "it has conflicts of a merge".
    pub reason: String,
}

#[derive(Default)]
pub(super) struct FoundUpdates {
    pub(super) updates: Vec<PackageUpdate>,
    /// The lock files that say so.
    pub(super) read: Vec<String>,
    pub(super) unread: Vec<UnreadLockfile>,
}

/// `declared` are the packages that came or went in a `package.json`. They are
/// listed there.
pub(super) fn find_package_updates(
    now: &Side,
    commit: &str,
    files: &[ChangedFile],
    declared: &[ChangedPackage],
) -> Result<FoundUpdates, Problem> {
    let mut found = FoundUpdates::default();
    for file in files {
        let (Some(before), Some(after)) = (&file.before, &file.after) else { continue };
        if !is_readable(after) || !is_readable(before) {
            continue;
        }
        let text = |bytes: Vec<u8>| String::from_utf8_lossy(&bytes).into_owned();
        let old = git::read_at(&now.root, commit, before).ok().map(text);
        let new = std::fs::read(now.root.join(after)).ok().map(text);
        let updates = match (old, new) {
            (Some(old), Some(new)) => package_updates_between(now.db, &now.root, after, old, new)?,
            _ => Err("one of the two versions can't be read".to_owned()),
        };
        match updates {
            Ok(updates) => {
                found.read.push(after.clone());
                found.updates.extend(updates);
            }
            Err(reason) => {
                found.unread.push(UnreadLockfile { file_path: after.clone(), reason });
            }
        }
    }
    let is_listed = |update: &PackageUpdate| {
        (update.before.is_none() || update.after.is_none())
            && update.through.is_empty()
            && declared.iter().any(|package| package.name == update.package)
    };
    found.updates.retain(|update| !is_listed(update));
    Ok(found)
}
