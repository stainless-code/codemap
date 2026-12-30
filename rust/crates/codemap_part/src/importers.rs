//! Files around others: what they import, and who imports them.

use std::cell::OnceCell;
use std::collections::BTreeSet;
use std::path::Path;

use codemap_impact::has_test_name;
use codemap_modules::paths::folder_of;
use codemap_modules::{ImportKind, Loads, Modules, NamedImport, PackageDependents, package_name};
use codemap_recipes::{Plan, Scope, Values};
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

use crate::anchors::{Anchors, Note, NoteKind, starts_with};
use crate::specifiers::{self, Specifier};
use crate::{Files, Reason};

pub(crate) struct Around<'a> {
    pub(crate) root: &'a Path,
    pub(crate) modules: &'a Modules,
    pub(crate) project: &'a [String],
    /// Also to those who import a package without leading to its source.
    pub(crate) through_packages: bool,
}

impl Around<'_> {
    /// With what the question names, and with notes about that.
    pub(crate) fn find(
        &self,
        values: &Values,
        plan: Option<&Plan>,
    ) -> (Files, Vec<String>, Vec<Note>) {
        let mut anchors = Anchors::read(self.root, values, plan);
        let files = self.files(&mut anchors, values, plan);
        let Anchors { named, notes, .. } = anchors;
        (files.map_or_else(Files::All, Files::Only), named, notes)
    }

    fn files(
        &self,
        anchors: &mut Anchors,
        values: &Values,
        plan: Option<&Plan>,
    ) -> Result<Vec<String>, Reason> {
        if anchors.named.is_empty() {
            return Err(Reason::NoAnchor);
        }
        if anchors.are_rejected() && anchors.gone.is_empty() {
            return Err(Reason::AnchorsRejected);
        }
        let mut chosen: BTreeSet<String> = anchors.files.iter().cloned().collect();
        for prefix in std::mem::take(&mut anchors.prefixes) {
            let before = chosen.len();
            let matching = self.project.iter().filter(|path| starts_with(path, &prefix));
            let mut has_match = false;
            for path in matching {
                has_match = true;
                chosen.insert(path.clone());
            }
            if !has_match && chosen.len() == before {
                anchors.note(NoteKind::EmptyPrefix, &prefix);
            }
        }

        let imports = Imports::read(self);
        let seeds: BTreeSet<String> = chosen.iter().chain(&anchors.gone).cloned().collect();
        match plan.map_or(Scope::Neighbours, |plan| plan.scope) {
            Scope::Neighbours => {
                chosen.extend(imports.imported_by(&seeds));
                chosen.extend(imports.importers_of(&seeds, &anchors.gone)?);
            }
            Scope::Importers => {
                let mut frontier = seeds.clone();
                let mut seen = seeds;
                let mut gone = &anchors.gone[..];
                let packages = self.through_packages.then(|| imports.packages());
                for _ in 0..depth(values, plan) {
                    let mut found = imports.importers_of(&frontier, gone)?;
                    if let Some(packages) = &packages {
                        found.extend(users_of(&frontier, packages));
                    }
                    frontier = found.into_iter().filter(|file| seen.insert(file.clone())).collect();
                    if frontier.is_empty() {
                        break;
                    }
                    chosen.extend(frontier.iter().cloned());
                    gone = &[];
                }
            }
            Scope::Calls | Scope::Ancestors | Scope::Descendants => return Err(Reason::NeedsIndex),
        }
        if chosen.is_empty()
            && anchors.are_rejected()
            && !anchors.gone.is_empty()
            && anchors.notes.iter().all(|note| note.kind != NoteKind::EmptyPrefix)
        {
            return Err(Reason::AnchorsRejected);
        }
        Ok(self.project.iter().filter(|path| chosen.contains(*path)).cloned().collect())
    }
}

/// How many imports to follow: at least one, and as many as the question says.
#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "not below 0")]
fn depth(values: &Values, plan: Option<&Plan>) -> u32 {
    let value = plan.and_then(|plan| plan.depth_param.as_ref()).and_then(|name| values.get(name));
    let depth = match value {
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::String(text)) => text.trim_ascii().parse().ok(),
        _ => None,
    };
    depth.filter(|depth| *depth >= 0.0).map_or(1, |depth| depth as u32)
}

struct Import {
    specifier: String,
    kind: ImportKind,
    target: OnceCell<Option<String>>,
}

/// What all files of the project import. An import is followed only when it may
/// lead to a file that somebody looks for.
struct Imports<'a> {
    around: &'a Around<'a>,
    /// In the order of the project.
    of_files: Vec<Vec<Import>>,
    places: FxHashMap<&'a str, usize>,
}

impl<'a> Imports<'a> {
    fn read(around: &'a Around<'a>) -> Self {
        let specifiers: Vec<Vec<Specifier>> =
            around.project.par_iter().map(|path| specifiers::read(around.root, path)).collect();
        let import = |(specifier, kind)| Import { specifier, kind, target: OnceCell::new() };
        Self {
            around,
            of_files: specifiers
                .into_iter()
                .map(|specifiers| specifiers.into_iter().map(import).collect())
                .collect(),
            places: (0..).zip(around.project).map(|(at, path)| (&**path, at)).collect(),
        }
    }

    /// Files of the project that `files` import.
    fn imported_by(&self, files: &BTreeSet<String>) -> Vec<String> {
        let Around { root, modules, .. } = *self.around;
        let mut found = Vec::new();
        for file in files {
            if let Some(&place) = self.places.get(&**file) {
                let own = self.of_files[place].iter();
                found.extend(own.filter_map(|import| self.target(file, import)).cloned());
            } else {
                // One that Git ignores.
                let own = specifiers::read(root, file).into_iter();
                found.extend(
                    own.filter_map(|(specifier, kind)| modules.resolve(file, &specifier, kind)),
                );
            }
        }
        found.retain(|path| self.places.contains_key(&**path));
        found
    }

    /// Files that import one of `targets`. `gone` are those of them that aren't
    /// there any more.
    fn importers_of(
        &self,
        targets: &BTreeSet<String>,
        gone: &[String],
    ) -> Result<Vec<String>, Reason> {
        let names = Names::of(targets);
        let gone_paths = (!gone.is_empty()).then(|| self.around.modules.gone_paths(gone));
        let mut found = Vec::new();
        for (file, imports) in self.around.project.iter().zip(&self.of_files) {
            if targets.contains(file) {
                continue;
            }
            let leads_there = |import: &Import| {
                names.may_be_meant_by(&import.specifier)
                    && (self.target(file, import).is_some_and(|path| targets.contains(path))
                        || gone_paths.as_ref().is_some_and(|gone| {
                            gone.meant_by(file, &import.specifier, Loads::Both).is_some()
                        }))
            };
            if imports.iter().any(leads_there) {
                found.push(file.clone());
            }
        }
        if gone_paths.is_some_and(|gone| !gone.into_unmappable().is_empty()) {
            return Err(Reason::UnresolvedImports);
        }
        Ok(found)
    }

    /// Who imports the packages of the project by their name.
    fn packages(&self) -> PackageDependents<'a> {
        let Around { modules, project, .. } = *self.around;
        let folders: BTreeSet<&str> = project.iter().map(|path| folder_of(path)).collect();
        let packages = folders.iter().flat_map(|folder| modules.packages_around(folder));
        let names: FxHashSet<String> = packages.map(|package| package.name().to_owned()).collect();
        let named = project.iter().zip(&self.of_files).flat_map(|(file, imports)| {
            let of_packages =
                imports.iter().filter(|import| names.contains(package_name(&import.specifier)));
            of_packages.map(|import| {
                let specifier = import.specifier.clone();
                let named = NamedImport { file: file.clone(), specifier, is_type_only: false };
                (named, self.target(file, import).cloned())
            })
        });
        PackageDependents::new(modules, project.iter().cloned().collect(), named)
    }

    fn target<'i>(&self, file: &str, import: &'i Import) -> Option<&'i String> {
        let Import { specifier, kind, target } = import;
        target.get_or_init(|| self.around.modules.resolve(file, specifier, *kind)).as_ref()
    }
}

/// Nobody is concerned by a change of a test, except who imports the test itself.
fn users_of(files: &BTreeSet<String>, packages: &PackageDependents) -> Vec<String> {
    let sources = files.iter().filter(|file| !has_test_name(file));
    let groups = sources.flat_map(|file| packages.of_file(file));
    groups.flat_map(|group| group.importers.keys().cloned().collect::<Vec<_>>()).collect()
}

/// The names of files and of the folders around them. `./a/b` leads to none
/// that isn't called `b`.
struct Names {
    files: BTreeSet<String>,
    folders: BTreeSet<String>,
}

impl Names {
    fn of(paths: &BTreeSet<String>) -> Self {
        let (mut files, mut folders) = (BTreeSet::new(), BTreeSet::new());
        for path in paths {
            let path = path.to_lowercase();
            let mut parts = path.split('/').rev();
            let name = parts.next().unwrap_or_default();
            files.extend(starts_of(name).map(str::to_owned));
            folders.extend(parts.map(str::to_owned));
        }
        Self { files, folders }
    }

    /// A disk may ignore case, so this does too.
    fn may_be_meant_by(&self, specifier: &str) -> bool {
        if !specifier.starts_with("./") && !specifier.starts_with("../") {
            return true;
        }
        let specifier = specifier.to_lowercase();
        let last = specifier.trim_end_matches('/').rsplit('/').next().unwrap_or_default();
        matches!(last, "" | "." | "..")
            || specifier.ends_with('/')
            || self.folders.contains(last)
            || starts_of(last).any(|start| self.files.contains(start))
    }
}

/// `a.test.ts`, `a.test` and `a`
fn starts_of(name: &str) -> impl Iterator<Item = &str> {
    let ends = name.char_indices().filter(|&(at, letter)| at > 0 && matches!(letter, '.' | '?'));
    std::iter::once(name).chain(ends.map(|(at, _)| &name[..at]))
}
