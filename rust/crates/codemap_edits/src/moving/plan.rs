//! Which files get which new place.

use std::fs::{self, DirEntry};
use std::path::Path;

use codemap_modules::Planned;
use codemap_project::{Config, git, paths};
use codemap_search::files;
use codemap_text::js;
use rustc_hash::{FxHashMap, FxHashSet};

use super::answer::{LeftAlone, MovedFile};
use crate::Problem;
use crate::ask::Ask;
use crate::replace::is_free;
use crate::target::Root;

/// All paths are below the real folder of the project.
pub(super) struct Plan {
    /// What was asked for: a file or a folder.
    pub(super) from: String,
    pub(super) to: String,
    pub(super) is_folder: bool,
    pub(super) files: Vec<MovedFile>,
    /// Folders that go with their last file, the deepest one first.
    pub(super) emptied: Vec<String>,
    /// The folder only changes its case, on a disk that has it under the new name
    /// already. Then it is renamed itself.
    pub(super) is_new_spelling: bool,
    /// What Git ignores in the folder, and imports in Python.
    pub(super) named: Vec<LeftAlone>,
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
        if from.is_empty() {
            return refuse("the project itself can't be moved.");
        }
        let is_folder = real.join(&from).is_dir();
        let new = written(to);
        // `src/lib/` is the folder for a file.
        let to = if to.ends_with(['/', '\\']) && !is_folder {
            paths::in_project(named, &format!("{new}/{}", name_of(&from)))
        } else {
            new
        };
        let to = match root.find_new(&to) {
            Ok(to) => to,
            Err((path, reason)) => return refuse(format!("{path}: {}.", reason.text())),
        };
        if from == to {
            return refuse(format!("{from} is there already."));
        }
        let mut above = to.match_indices('/').map(|(slash, _)| &to[..slash]);
        let is_there = |path: &str| real.join(path).exists() && !real.join(path).is_dir();
        if let Some(file) = above.find(|path| is_there(path)) {
            return refuse(format!("{file} is a file, not a folder."));
        }
        if is_folder && is_there(&to) {
            return refuse(format!("{to} is there already."));
        }
        let mut plan = Self {
            files: vec![MovedFile { from: from.clone(), to: to.clone() }],
            from,
            to,
            is_folder,
            emptied: Vec::new(),
            is_new_spelling: false,
            named: Vec::new(),
            new_places: FxHashMap::default(),
        };
        if is_folder {
            plan.take_folder(ask, config, &real)?;
        } else if !ask.has_file(&plan.from) {
            return refuse(format!(
                "{} isn't in the index, so codemap can't say who uses it.",
                plan.from
            ));
        } else {
            plan.check_is_free(&real)?;
        }
        plan.check_ignored(&real)?;
        let places = plan.files.iter().map(|file| (file.from.clone(), file.to.clone()));
        plan.new_places = places.collect();
        plan.name_unedited(ask);
        Ok(plan)
    }

    /// Nobody would find a file there again. One that Git tracks although a rule
    /// ignores it can go to another such place.
    fn check_ignored(&mut self, root: &Path) -> Result<(), Problem> {
        let old: Vec<&str> = self.files.iter().map(|file| &*file.from).collect();
        let new: Vec<&str> = self.files.iter().map(|file| &*file.to).collect();
        let (before, after) = (git::ignored(root, &old), git::ignored(root, &new));
        let moved: FxHashSet<&str> = old.into_iter().collect();
        // A `.gitignore` in the folder says the same at its new place.
        let is_ignored = |file: &&MovedFile| {
            let rule = before.get(&file.from).and_then(Option::as_deref);
            after.contains_key(&file.to) || rule.is_some_and(|rule| moved.contains(rule))
        };
        let files: Vec<&MovedFile> = self.files.iter().filter(is_ignored).collect();
        if let Some(file) = files.iter().find(|file| !before.contains_key(&file.from)) {
            return refuse(format!("Git ignores {}, so the file would be lost there.", file.to));
        }
        self.named.extend(files.into_iter().map(|file| LeftAlone {
            file_path: file.to.clone(),
            line_start: 1,
            text: name_of(&file.to).to_owned(),
            reason: "Git ignores this place too, so add it with `git add --force`".to_owned(),
        }));
        Ok(())
    }

    /// Codemap knows where imports in Python lead, but doesn't edit them.
    fn name_unedited(&mut self, ask: &Ask) {
        let language = self.files.iter().find_map(|file| ask.unfollowed_language(&file.from));
        let Some(language) = language else { return };
        let imports = ask.list(
            "SELECT file_path, source, resolved_path, line_number FROM imports
             WHERE resolved_path IS NOT NULL
               AND file_path IN (SELECT path FROM other_language_files)
             ORDER BY file_path, line_number, source",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        );
        for (file, source, target, line_start) in imports {
            let (file, source, target): (String, String, String) = (file, source, target);
            let is_relative = source.starts_with('.');
            let is_wrong = match (self.moves(&file), self.moves(&target)) {
                (true, true) => !is_relative,
                (true, false) => is_relative,
                (false, is_moved) => is_moved,
            };
            if is_wrong {
                let target = self.place_of(&target);
                self.named.push(LeftAlone {
                    file_path: self.place_of(&file).to_owned(),
                    line_start,
                    text: source,
                    reason: format!(
                        "it leads to {target}, and codemap doesn't edit {language} yet"
                    ),
                });
            }
        }
    }

    /// Every file that Git doesn't ignore moves, also one that isn't in the index.
    fn take_folder(&mut self, ask: &Ask, config: &Config, real: &Path) -> Result<(), Problem> {
        let (from, to) = (&self.from, &self.to);
        let start = format!("{from}/");
        let mut listed = files::list(config, None)?;
        listed.retain(|path| path.starts_with(&start));
        if listed.is_empty() || !listed.iter().any(|path| ask.has_file(path)) {
            return refuse(format!("{from} has no file that codemap knows."));
        }
        if let Some(inner) = listed.iter().find(|path| is_repository(&real.join(path))) {
            return refuse(format!("{inner} is a Git repository of its own."));
        }
        let new_place =
            |path: String| MovedFile { to: format!("{to}{}", &path[from.len()..]), from: path };
        self.files = listed.into_iter().map(new_place).collect();
        self.is_new_spelling = is_free(&real.join(from), &real.join(to)) && real.join(to).exists();
        if self.is_new_spelling {
            self.emptied.push(self.from.clone());
            return Ok(());
        }
        if let Some(file) =
            self.files.iter().find(|file| !is_free(&real.join(&file.from), &real.join(&file.to)))
        {
            return refuse(format!("{} is there already.", file.to));
        }
        let mut walk = Walk::of(real, &self.files);
        walk.empties(from);
        let Walk { mut stays, mut emptied, .. } = walk;
        // `src/old` can move to `src/old/deep`.
        emptied.retain(|folder| !paths::is_below(folder, to));
        stays.sort_by(|a, b| js::compare(a, b));
        self.emptied = emptied;
        self.named = stays
            .into_iter()
            .map(|path| LeftAlone {
                text: name_of(&path).to_owned(),
                file_path: path,
                line_start: 1,
                reason: "Git doesn't know it, so it stays".to_owned(),
            })
            .collect();
        Ok(())
    }

    /// A disk that ignores case has the file at the new place too, if only its
    /// case changes.
    fn check_is_free(&self, root: &Path) -> Result<(), Problem> {
        let (from, to) = (&self.from, &self.to);
        let new = root.join(to);
        if is_free(&root.join(from), &new) {
            return Ok(());
        }
        if new.is_dir() {
            let name = name_of(from);
            return refuse(format!("{to} is a folder. Did you mean {to}/{name}?"));
        }
        refuse(format!("{to} is there already."))
    }

    /// Where a file is after the move.
    pub(super) fn place_of<'a>(&'a self, path: &'a str) -> &'a str {
        self.new_places.get(path).map_or(path, String::as_str)
    }

    /// The same for a folder too.
    pub(super) fn place_of_any(&self, path: &str) -> String {
        if let Some(place) = self.new_places.get(path) {
            return place.clone();
        }
        let goes = self.emptied.iter().any(|folder| folder == path);
        let below = path.strip_prefix(&*self.from).filter(|_| goes);
        below.map_or_else(|| path.to_owned(), |rest| format!("{}{rest}", self.to))
    }

    pub(super) fn moves(&self, path: &str) -> bool {
        self.new_places.contains_key(path)
    }

    /// For the resolver, which asks the disk.
    pub(super) fn planned(&self, root: &Path) -> Planned {
        let files: Vec<_> =
            self.files.iter().map(|file| (root.join(&file.from), root.join(&file.to))).collect();
        let emptied: Vec<_> = self.emptied.iter().map(|folder| root.join(folder)).collect();
        Planned::new(&files, &emptied)
    }
}

/// Looks for what is left in a folder.
struct Walk<'a> {
    real: &'a Path,
    moved: FxHashSet<&'a str>,
    /// Those with a moved file somewhere in them.
    folders: FxHashSet<&'a str>,
    stays: Vec<String>,
    emptied: Vec<String>,
}

impl<'a> Walk<'a> {
    fn of(real: &'a Path, files: &'a [MovedFile]) -> Self {
        let moved: FxHashSet<&str> = files.iter().map(|file| &*file.from).collect();
        let above = |path: &'a str| path.match_indices('/').map(|(slash, _)| &path[..slash]);
        let folders = files.iter().flat_map(|file| above(&file.from)).collect();
        Self { real, moved, folders, stays: Vec::new(), emptied: Vec::new() }
    }

    /// Whether nothing is left.
    fn empties(&mut self, folder: &str) -> bool {
        let Ok(entries) = fs::read_dir(self.real.join(folder)) else { return false };
        let mut is_empty = true;
        for entry in entries.flatten() {
            let path = format!("{folder}/{}", entry.file_name().to_string_lossy());
            let is_folder = entry.file_type().is_ok_and(|kind| kind.is_dir());
            if is_folder && (self.folders.contains(&*path) || is_hollow(&entry.path())) {
                is_empty &= self.empties(&path);
            } else if !self.moved.contains(&*path) {
                is_empty = false;
                self.stays.push(path);
            }
        }
        if is_empty {
            self.emptied.push(folder.to_owned());
        }
        is_empty
    }
}

fn name_of(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Whether there is no file in the folder, at any depth.
fn is_hollow(folder: &Path) -> bool {
    let is_hollow = |entry: DirEntry| {
        entry.file_type().is_ok_and(|kind| kind.is_dir()) && is_hollow(&entry.path())
    };
    fs::read_dir(folder)
        .is_ok_and(|entries| entries.into_iter().all(|entry| entry.is_ok_and(is_hollow)))
}

/// Git lists the folder of one, and nothing in it.
fn is_repository(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|found| found.is_dir())
}
