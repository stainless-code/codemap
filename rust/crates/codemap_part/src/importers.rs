//! Files around others: what they import, and who imports them.

use std::cell::OnceCell;
use std::collections::BTreeSet;
use std::path::Path;

use codemap_modules::{ImportKind, Loads, Modules};
use codemap_recipes::{Plan, Scope, Values};
use rayon::prelude::*;
use rustc_hash::FxHashMap;
use serde_json::Value;

use crate::anchors::{Anchors, Note, NoteKind, starts_with};
use crate::specifiers::{self, Specifier};
use crate::{Files, Reason};

pub(crate) struct Search<'a> {
    pub(crate) root: &'a Path,
    pub(crate) modules: &'a Modules,
    pub(crate) project: &'a [String],
}

impl Search<'_> {
    /// With what the question names, and with notes about that.
    pub(crate) fn around(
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
                for _ in 0..depth(values, plan) {
                    let found = imports.importers_of(&frontier, gone)?;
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
    search: &'a Search<'a>,
    /// In the order of the project.
    of_files: Vec<Vec<Import>>,
    places: FxHashMap<&'a str, usize>,
}

impl<'a> Imports<'a> {
    fn read(search: &'a Search<'a>) -> Self {
        let specifiers: Vec<Vec<Specifier>> =
            search.project.par_iter().map(|path| specifiers::read(search.root, path)).collect();
        let import = |(specifier, kind)| Import { specifier, kind, target: OnceCell::new() };
        Self {
            search,
            of_files: specifiers
                .into_iter()
                .map(|specifiers| specifiers.into_iter().map(import).collect())
                .collect(),
            places: (0..).zip(search.project).map(|(at, path)| (&**path, at)).collect(),
        }
    }

    /// Files of the project that `files` import.
    fn imported_by(&self, files: &BTreeSet<String>) -> Vec<String> {
        let Search { root, modules, .. } = *self.search;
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
        let gone_paths = (!gone.is_empty()).then(|| self.search.modules.gone_paths(gone));
        let mut found = Vec::new();
        for (file, imports) in self.search.project.iter().zip(&self.of_files) {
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

    fn target<'i>(&self, file: &str, import: &'i Import) -> Option<&'i String> {
        let Import { specifier, kind, target } = import;
        target.get_or_init(|| self.search.modules.resolve(file, specifier, *kind)).as_ref()
    }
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
