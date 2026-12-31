use std::collections::VecDeque;

use indexmap::{IndexMap, IndexSet};
use rustc_hash::FxHashSet;

use crate::{Id, Lock, Package};

/// A package that a `package.json` asks for, and that isn't the same any more.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Update {
    /// The folder of the `package.json`, from the one of the lock file.
    pub folder: String,
    /// As the `package.json` calls it, which is what an import names.
    pub name: String,
    pub before: Option<String>,
    pub after: Option<String>,
    /// The packages behind it that are different, the nearest first.
    pub through: Vec<Version>,
}

/// One that others need. `before` or `after` is missing if it came or went.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub name: String,
    pub before: Option<String>,
    pub after: Option<String>,
}

/// What differs between two lock files of one project.
pub fn updates(before: &Lock, after: &Lock) -> Vec<Update> {
    let folders: IndexSet<&String> = before.folders.keys().chain(after.folders.keys()).collect();
    let nothing = IndexMap::new();
    let mut updates = Vec::new();
    for folder in folders {
        let old = before.folders.get(folder).unwrap_or(&nothing);
        let new = after.folders.get(folder).unwrap_or(&nothing);
        let names: IndexSet<&String> = old.keys().chain(new.keys()).collect();
        for name in names {
            let (was, is) = (old.get(name).copied(), new.get(name).copied());
            let (all_before, all_now) = (behind(before, was), behind(after, is));
            let through = differences(&all_before, &all_now);
            let is_same = match (was, is) {
                (Some(was), Some(is)) => {
                    before.packages[was].identity() == after.packages[is].identity()
                }
                _ => false,
            };
            if is_same && through.is_empty() {
                continue;
            }
            updates.push(Update {
                folder: folder.clone(),
                name: name.clone(),
                before: was.map(|id| before.packages[id].version.clone()),
                after: is.map(|id| after.packages[id].version.clone()),
                through,
            });
        }
    }
    updates
}

impl Lock {
    /// The packages that a `package.json` asks for and that need this one, or
    /// are it: the folder and the name of each.
    pub fn needing(&self, name: &str) -> Vec<(&str, &str)> {
        let has = |id: Id| behind(self, Some(id)).iter().any(|package| package.name == name);
        let folders = self.folders.iter();
        let asked = folders.flat_map(|(folder, asked)| asked.iter().map(move |one| (folder, one)));
        asked
            .filter(|(_, (_, id))| has(**id))
            .map(|(folder, (name, _))| (&**folder, &**name))
            .collect()
    }
}

impl Package {
    fn identity(&self) -> (&str, &str, &str) {
        (&self.name, &self.version, &self.source)
    }
}

/// The package and all that come with it, the nearest first.
fn behind(lock: &Lock, start: Option<Id>) -> Vec<&Package> {
    let mut seen: FxHashSet<Id> = start.into_iter().collect();
    let mut open: VecDeque<Id> = start.into_iter().collect();
    let mut found = Vec::new();
    while let Some(id) = open.pop_front() {
        let package = &lock.packages[id];
        found.push(package);
        open.extend(package.needs.iter().copied().filter(|need| seen.insert(*need)));
    }
    found
}

/// Without the first ones, which the caller compares.
fn differences(before: &[&Package], now: &[&Package]) -> Vec<Version> {
    let old: FxHashSet<_> = before.iter().map(|package| package.identity()).collect();
    let new: FxHashSet<_> = now.iter().map(|package| package.identity()).collect();
    let mut found: IndexMap<&str, Version> = IndexMap::new();
    for (packages, others, is_new) in [(now, &old, true), (before, &new, false)] {
        for package in packages.iter().skip(1).filter(|one| !others.contains(&one.identity())) {
            let version = found.entry(&package.name).or_insert_with(|| Version {
                name: package.name.clone(),
                before: None,
                after: None,
            });
            let place = if is_new { &mut version.after } else { &mut version.before };
            place.get_or_insert_with(|| package.version.clone());
        }
    }
    found.into_values().collect()
}
