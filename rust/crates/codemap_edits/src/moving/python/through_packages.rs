//! `falcon.util.deprecation.Warn` behind `import falcon.util`: the code reaches a module
//! through its package, and no import of the file names it. Where that is right depends on
//! who loads the module, so nobody corrects it, but it has to be looked at.

use std::collections::BTreeMap;
use std::fs;
use std::ops::Range;

use codemap_modules::Target;
use codemap_python::{Imported, MemberUse, Places, places};
use codemap_text::Lines;
use rayon::prelude::*;
use rustc_hash::FxHashSet;

use super::super::answer::LeftAlone;
use super::{File, Python, join, stem_of};
use crate::ask::Ask;

/// A name that leads through a package, and the bytes where it stands.
struct Reached {
    place: Range<usize>,
    /// As an import would write it.
    module: String,
}

impl Python<'_> {
    /// `said` are the names that are left alone already, with their files after the move.
    pub(super) fn through_packages(&self, ask: &Ask, said: &[LeftAlone]) -> Vec<LeftAlone> {
        let moved = self.files.keys().filter(|path| self.plan.moves(path));
        let ends: Vec<String> = moved
            .filter_map(|path| Some(format!(".{}", stem_of(path).rsplit('/').next()?)))
            .collect();
        let files = ask.texts("SELECT path FROM files WHERE language = 'python'", []);
        let look_into = |path: &String| {
            let text = fs::read_to_string(self.root.join(path)).unwrap_or_default();
            let may_reach = ends.iter().any(|end| text.contains(end));
            if may_reach { self.reached_in(path, &text, said) } else { Vec::new() }
        };
        files.par_iter().flat_map_iter(look_into).collect()
    }

    fn reached_in(&self, path: &str, text: &str, said: &[LeftAlone]) -> Vec<LeftAlone> {
        let Some(places) = places(text, path) else { return Vec::new() };
        let file = File {
            path,
            place: self.plan.place_of(path),
            text,
            hash: String::new(),
            lines: Lines::of(text),
            modules: &FxHashSet::default(),
        };
        // What an import of the file names, or something around or below it, is said there.
        let is_below = |module: &str, package: &str| {
            let rest = module.strip_prefix(package);
            rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
        };
        let said: Vec<&str> = said
            .iter()
            .filter(|one| one.file_path == file.place)
            .map(|one| one.text.as_str())
            .collect();
        let is_said =
            |module: &str| said.iter().any(|said| is_below(module, said) || is_below(said, module));
        let mut left = Vec::new();
        for Reached { place, module } in self.reached(&file, &places) {
            let Some(new) = self.new_name(&file, &module).filter(|_| !is_said(&module)) else {
                continue;
            };
            let reason = match new {
                Ok(new) => format!("its module is {new} now"),
                Err(reason) => reason,
            };
            left.push(LeftAlone {
                file_path: file.place.to_owned(),
                line_start: file.line_of(place.start),
                text: text[place].to_owned(),
                reason,
            });
        }
        left
    }

    /// The longest name of each chain that leads to a moved file.
    fn reached(&self, file: &File, places: &Places) -> Vec<Reached> {
        let mut found: BTreeMap<usize, Reached> = BTreeMap::new();
        for member in &places.members {
            let place = member.object.start..member.place.end;
            let is_longer = found.get(&place.start).is_none_or(|known| known.place.end < place.end);
            if !is_longer {
                continue;
            }
            if let Some(module) = self.module_of(file, places, member) {
                found.insert(place.start, Reached { place, module });
            }
        }
        found.into_values().collect()
    }

    /// `falcon.util.deprecation` for that name, or for `util.deprecation` behind
    /// `from falcon import util`.
    fn module_of(&self, file: &File, places: &Places, member: &MemberUse) -> Option<String> {
        let chain = &file.text[member.object.start..member.place.end];
        let (root, rest) = chain.split_once('.')?;
        let is_moved = |module: &str| matches!(self.before.find(file.path, module), Target::File(path) if self.plan.moves(&path));
        let imports = places.imports.iter().filter(|import| Some(import.scope) == member.scope);
        let mut bases = imports.filter_map(|import| base_of(file.text, import, root));
        // The import of a moved package is corrected, and all below comes with it.
        bases.find_map(|base| {
            let module = format!("{base}.{rest}");
            (!is_moved(&base) && is_moved(&module)).then_some(module)
        })
    }
}

/// The module or the package that an import calls `root`.
fn base_of(text: &str, import: &Imported, root: &str) -> Option<String> {
    let name = &text[import.name.clone()];
    let local = import.local.as_ref().map(|local| &text[local.clone()]);
    match &import.module {
        Some(module) => (local.unwrap_or(name) == root).then(|| join(module, name).into_owned()),
        None => match local {
            Some(local) => (local == root).then(|| name.to_owned()),
            None => (name.split('.').next() == Some(root)).then(|| root.to_owned()),
        },
    }
}
