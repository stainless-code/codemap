//! Places that may mean a symbol and that nobody can be sure of. The answer names them.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use codemap_modules::PythonModules;
use codemap_python::Places;
use codemap_text::{Lines, count};

use super::{find_module, module_of};
use crate::Place;
use crate::ask::Ask;
use crate::sources::read_text;

pub(super) const HAS_NAME: &str = "a text has the name";

pub(crate) struct Mentions<'a> {
    pub(crate) ask: &'a Ask<'a>,
    pub(crate) root: &'a Path,
    pub(crate) modules: &'a PythonModules,
    /// `pyproject.toml` and the like, which can name a function to start.
    pub(crate) manifests: &'a [String],
    pub(crate) name: &'a str,
    /// The modules that have it.
    pub(crate) holders: &'a BTreeSet<String>,
}

/// A file with the name in it.
pub(crate) struct Look<'a> {
    pub(crate) path: &'a str,
    pub(crate) text: &'a str,
    pub(crate) lines: &'a Lines,
    /// Nothing for a file with a syntax error.
    pub(crate) places: Option<&'a Places>,
    /// Whether somebody has decided about the text that starts here.
    pub(crate) is_known: &'a dyn Fn(usize) -> bool,
    /// Whether it uses the symbol or its module, so that the bare name can mean it.
    pub(crate) is_related: bool,
}

impl Mentions<'_> {
    pub(crate) fn in_file(&self, file: &Look) -> Vec<Place> {
        let mut found: BTreeMap<u32, &str> = BTreeMap::new();
        let mut add = |line: u32, reason: &'static str| {
            found.entry(line).or_insert(reason);
        };
        let name = self.name;
        if let Some(places) = file.places {
            let line_of = |at: usize| file.lines.line(count(at));
            let is_holder = self.holders.contains(module_of(file.path));
            for place in places.texts.iter().filter(|it| !(file.is_known)(it.start)) {
                let text = &file.text[place.clone()];
                if text == name {
                    if file.is_related {
                        add(line_of(place.start), HAS_NAME);
                    }
                } else if let Some(module) = text.strip_suffix(name)
                    && self.is_holder(file.path, module)
                {
                    add(line_of(place.start), "a text names it with its module");
                }
            }
            if is_holder {
                for place in places.computed.iter().filter(|it| !(file.is_known)(it.start)) {
                    let reason = "the code puts together which of its names it takes";
                    add(line_of(place.start), reason);
                }
            }
            let is_loader = self.loads_by_name(file.path);
            let member = format!(".{name}");
            for (line, number) in file.text.split('\n').zip(1..) {
                let example = line.trim_ascii_start();
                let is_example = example.starts_with(">>> ") || example.starts_with("... ");
                if is_holder && file.is_related && is_example && has_name(example, name) {
                    add(number, "an example in a text uses it");
                } else if is_loader && has_name(line, &member) {
                    add(number, "the file loads the module by its name");
                }
            }
        } else if let Some(line) = file.text.split('\n').position(|line| has_name(line, name)) {
            // It may import the symbol, or not.
            add(count(line) + 1, "the file has a syntax error");
        }
        let to_place = |(line, reason): (u32, &str)| Place {
            file_path: file.path.to_owned(),
            line_start: line.into(),
            reason: Some(reason.to_owned()),
        };
        found.into_iter().map(to_place).collect()
    }

    /// Whether the start of a text, `app.jobs.`, means a module that has the symbol. It
    /// can leave out the first packages.
    pub(crate) fn is_holder(&self, file: &str, start: &str) -> bool {
        let module = start.trim_end_matches(['.', ':']);
        if module.is_empty() || module.len() == start.len() {
            return false;
        }
        find_module(self.modules, file, module)
            .map_or_else(|| self.is_end_of_holder(module), |path| self.holders.contains(&path))
    }

    /// `import_module("app.tools")`
    fn loads_by_name(&self, file: &str) -> bool {
        let loaded = self.ask.texts(
            "SELECT DISTINCT resolved_path FROM dynamic_imports
             WHERE file_path = ? AND resolved_path IS NOT NULL",
            [file],
        );
        loaded.iter().any(|path| self.holders.contains(module_of(path)))
    }

    /// `serve = "app.main:serve"` in a `pyproject.toml`.
    pub(crate) fn in_manifests(&self) -> Vec<Place> {
        let mut found = Vec::new();
        for path in self.manifests {
            let Some(text) = read_text(self.root, path) else { continue };
            for (line, number) in text.split('\n').zip(1..) {
                let words = line.split(|c: char| !(c.is_alphanumeric() || "_.:".contains(c)));
                let names_it = words.filter_map(|word| word.strip_suffix(self.name)).any(|start| {
                    let module = start.trim_end_matches(['.', ':']);
                    module.len() < start.len()
                        && !module.is_empty()
                        && self.is_end_of_holder(module)
                });
                if names_it {
                    found.push(Place {
                        file_path: path.clone(),
                        line_start: number,
                        reason: Some("it names it with its module".to_owned()),
                    });
                }
            }
        }
        found
    }

    /// `app.main` for `src/app/main.py`
    fn is_end_of_holder(&self, module: &str) -> bool {
        let path = module.replace([':', '.'], "/");
        self.holders.iter().any(|holder| {
            let stem = holder.strip_suffix(".py").unwrap_or(holder);
            let stem = stem.strip_suffix("/__init__").unwrap_or(stem);
            stem.strip_suffix(&*path).is_some_and(|rest| rest.is_empty() || rest.ends_with('/'))
        })
    }
}

/// Whether it stands there as a word of its own.
fn has_name(line: &str, name: &str) -> bool {
    let is_part = |c: char| c == '_' || c.is_alphanumeric();
    line.match_indices(name).any(|(at, _)| {
        let is_start = name.starts_with('.') || !line[..at].ends_with(is_part);
        is_start && !line[at + name.len()..].starts_with(is_part)
    })
}
