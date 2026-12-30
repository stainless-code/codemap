//! Which files get which new place.

use std::fs;
use std::path::Path;

use codemap_modules::Planned;
use codemap_project::{Config, paths};
use rustc_hash::FxHashMap;

use super::answer::MovedFile;
use crate::Problem;
use crate::ask::Ask;
use crate::replace::is_free;
use crate::target::Root;

/// All paths are below the real folder of the project.
pub(super) struct Plan {
    /// What was asked for.
    pub(super) from: String,
    pub(super) to: String,
    pub(super) is_folder: bool,
    pub(super) files: Vec<MovedFile>,
    /// Folders that go with their last file, the deepest one first.
    pub(super) emptied: Vec<String>,
    new_places: FxHashMap<String, String>,
}

pub(super) fn refuse<T>(message: impl std::fmt::Display) -> Result<T, Problem> {
    Err(Problem::Refused(format!("codemap move: {message}")))
}

impl Plan {
    pub(super) fn of(ask: &Ask, config: &Config, from: &str, to: &str) -> Result<Self, Problem> {
        let named = &config.root;
        let real = paths::canonical(named);
        let root = Root { named, real: &real };
        let written = |path: &str| paths::in_project(named, path);
        let target = match root.find(&written(from)) {
            Ok(target) => target,
            Err((path, reason)) => return refuse(format!("{path}: {}.", reason.text())),
        };
        let from = target.path;
        let new = written(to);
        let to = if to.ends_with(['/', '\\']) {
            paths::in_project(named, &format!("{new}/{}", name_of(&from)))
        } else {
            new
        };
        let to = match root.find_new(&to) {
            Ok(to) => to,
            Err((path, reason)) => return refuse(format!("{path}: {}.", reason.text())),
        };
        if !ask.has_file(&from) {
            return refuse(format!("{from} isn't in the index, so codemap can't say who uses it."));
        }
        if from == to {
            return refuse(format!("{from} is there already."));
        }
        check_is_free(&real, &from, &to)?;
        let new_places = std::iter::once((from.clone(), to.clone())).collect();
        let files = vec![MovedFile { from: from.clone(), to: to.clone() }];
        Ok(Self { from, to, is_folder: false, files, emptied: Vec::new(), new_places })
    }

    /// Where a file is after the move.
    pub(super) fn place_of<'a>(&'a self, path: &'a str) -> &'a str {
        self.new_places.get(path).map_or(path, String::as_str)
    }

    /// The same for a folder too.
    pub(super) fn place_of_any(&self, path: &str) -> String {
        self.place_of(path).to_owned()
    }

    pub(super) fn moves(&self, path: &str) -> bool {
        self.new_places.contains_key(path)
    }

    /// For the resolver, which asks the disk.
    pub(super) fn planned(&self, root: &Path) -> Planned {
        let root = paths::canonical(root);
        let files: Vec<_> =
            self.files.iter().map(|file| (root.join(&file.from), root.join(&file.to))).collect();
        let emptied: Vec<_> = self.emptied.iter().map(|folder| root.join(folder)).collect();
        Planned::new(&files, &emptied)
    }
}

fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// A disk that ignores case has the file at the new place too, if only its case
/// changes.
fn check_is_free(root: &Path, from: &str, to: &str) -> Result<(), Problem> {
    let new = root.join(to);
    let Ok(found) = fs::symlink_metadata(&new) else { return Ok(()) };
    if is_free(&root.join(from), &new) {
        return Ok(());
    }
    if found.is_dir() {
        let name = name_of(from);
        return refuse(format!("{to} is a folder. Did you mean {to}/{name}?"));
    }
    refuse(format!("{to} is there already."))
}
