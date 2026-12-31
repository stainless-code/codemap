//! How one module names another one, as the project will be after the move.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use codemap_modules::paths::folder_of;
use codemap_modules::{LanguageModules as _, Planned, PythonModules, Target};

use codemap_python::ImportStatement;

use super::super::super::python::{Loading, full_name, relative_name, stem_of};
use super::Code;
use super::text::Group;
use crate::ask::Ask;

pub(super) struct Ways<'a> {
    pub(super) ask: &'a Ask<'a>,
    pub(super) root: &'a Path,
    pub(super) before: &'a PythonModules,
    pub(super) after: &'a PythonModules,
    pub(super) planned: &'a Arc<Planned>,
}

impl Ways<'_> {
    pub(super) fn loading<'a>(
        &'a self,
        texts: BTreeMap<&'a str, &'a str>,
        is_new: Option<&'a str>,
    ) -> Loading<'a> {
        let Self { ask, root, before, after, planned } = *self;
        Loading { ask, root, before, after, planned, moved: BTreeMap::new(), texts, is_new }
    }

    pub(super) fn find(&self, file: &str, module: &str) -> Target {
        self.before.find(file, module)
    }

    /// Whether `module` is this file.
    pub(super) fn leads(&self, file: &str, module: &str, path: &str) -> bool {
        self.find(file, module) == Target::File(path.to_owned())
    }

    pub(super) fn will_lead(&self, file: &str, module: &str) -> Target {
        self.planned.look(|| self.after.find(file, module))
    }

    /// The name of the module in `path`, for an import in `file`.
    pub(super) fn to(&self, file: &str, path: &str, is_relative: bool) -> Option<String> {
        let stem = stem_of(path);
        let starts = self.planned.look(|| self.after.starts(file));
        // Python also begins in the folder of a script, but not in a package.
        let is_outside = |start: &&String| {
            let folder =
                if start.is_empty() { self.root.to_owned() } else { self.root.join(start) };
            !codemap_disk::exists(&folder.join("__init__.py"))
        };
        let (outside, inside): (Vec<&String>, Vec<&String>) = starts.iter().partition(is_outside);
        let outermost: Vec<String> = outside.iter().copied().cloned().collect();
        let relative =
            way_up(file, stem, &outermost).or_else(|| relative_name(file, stem, &outermost));
        let source = self.after.sources_around(path).map(str::to_owned);
        let starts = source.iter().chain(outside).chain(inside);
        let absolute: Vec<String> = starts.filter_map(|start| full_name(start, stem)).collect();
        let (first, last) = if is_relative { (relative, None) } else { (None, relative) };
        let mut all = first.into_iter().chain(absolute).chain(last);
        all.find(|name| self.will_lead(file, name) == Target::File(path.to_owned()))
    }

    /// The group of an import among others: `from module import …`, or `import module`.
    pub(super) fn group(&self, file: &str, module: &str) -> Group {
        if module.starts_with('.') {
            return Group::Own;
        }
        match self.will_lead(file, module) {
            Target::StandardLibrary => Group::StandardLibrary,
            Target::Package | Target::Missing => Group::Installed,
            Target::File(_) | Target::Folder => Group::Own,
        }
    }

    pub(super) fn group_of(&self, code: &Code, import: &ImportStatement) -> Group {
        let module = import.module.as_ref().unwrap_or(&import.names[0].name);
        self.group(&code.path, code.at(module))
    }

    /// Whether others who install the project get this file.
    pub(super) fn is_installed(&self, file: &str) -> bool {
        self.planned.look(|| self.after.package_with_file(file).is_some())
    }

    /// What `module` of the old file has to be in `file`. Nothing if no name leads there.
    pub(super) fn carry(&self, from: &str, module: &str, file: &str) -> Option<String> {
        let target = self.find(from, module);
        if !module.starts_with('.') || folder_of(from) == folder_of(file) {
            return (self.will_lead(file, module) == target).then(|| module.to_owned());
        }
        match target {
            Target::File(path) => self.to(file, &path, true),
            _ => None,
        }
    }

    /// Whether the file, or else those beside it, import modules of the project with a
    /// dot in front.
    pub(super) fn is_relative(&self, file: &str) -> bool {
        let sources = |pattern: String| {
            self.ask.texts(
                "SELECT i.source FROM imports i JOIN files f ON f.path = i.file_path
                 WHERE f.language = 'python' AND i.file_path GLOB ?1
                   AND i.resolved_path IS NOT NULL ORDER BY i.file_path = ?2 DESC, i.id LIMIT 60",
                [&*pattern, file],
            )
        };
        let own = sources(glob(file));
        let near = if own.is_empty() {
            sources(format!("{}/*", glob(folder_of(file))).trim_start_matches("./").to_owned())
        } else {
            own
        };
        near.iter().filter(|source| source.starts_with('.')).count() * 2 > near.len()
    }
}

fn glob(path: &str) -> String {
    path.replace('[', "[[]")
}

/// `..` from `app/web/a.py` to the package `app`.
fn way_up(file: &str, stem: &str, starts: &[String]) -> Option<String> {
    let mut package = folder_of(file);
    let mut dots = ".".to_owned();
    while package != "." && !starts.iter().any(|start| start == package) {
        if package == stem {
            return Some(dots);
        }
        package = folder_of(package);
        dots.push('.');
    }
    None
}
