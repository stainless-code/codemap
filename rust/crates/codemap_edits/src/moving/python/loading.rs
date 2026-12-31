//! Python loads a file from its first line to its last one. If a file imports a name
//! from another one that is still loading, the name may not be there yet.
//!
//! So whenever a move brings files into a circle, this plays through how Python loads
//! them, once before the move and once after it.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use codemap_modules::{Planned, PythonModules, Target};
use codemap_python::When;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};

use super::super::plan::refuse;
use super::code::Code;
use crate::Problem;
use crate::ask::Ask;

/// Which file imports which one while it loads.
type Links = BTreeMap<String, Vec<String>>;

pub(in crate::moving) struct Loading<'a> {
    pub(in crate::moving) ask: &'a Ask<'a>,
    pub(in crate::moving) root: &'a Path,
    pub(in crate::moving) before: &'a PythonModules,
    pub(in crate::moving) after: &'a PythonModules,
    pub(in crate::moving) planned: &'a Arc<Planned>,
    /// Files that get another place, by the one they have today.
    pub(in crate::moving) moved: BTreeMap<&'a str, &'a str>,
    /// Texts that change, by the place after the move.
    pub(in crate::moving) texts: BTreeMap<&'a str, &'a str>,
    /// A file that isn't there yet.
    pub(in crate::moving) is_new: Option<&'a str>,
}

/// What a file does while it loads, from the top to the bottom.
struct Module {
    steps: Vec<Step>,
}

enum Step {
    /// The file has this name from here on.
    Bind(String),
    Import {
        /// The file, with the packages around it.
        target: Option<String>,
        /// Names that it takes from it. A name can be a module of its own.
        names: Vec<(String, Option<String>)>,
        line: u32,
        /// In `try`, where a failure is expected.
        is_guarded: bool,
    },
}

/// `from` takes `name` from `to`, which isn't as far yet.
struct Failure {
    from: String,
    line: u32,
    to: String,
    name: String,
}

struct Run<'m> {
    modules: &'m FxHashMap<String, Module>,
    /// What each file that has begun to load offers so far.
    names: FxHashMap<&'m str, FxHashSet<&'m str>>,
    done: FxHashSet<&'m str>,
}

impl Loading<'_> {
    /// `new` are the imports that come with the move, besides those of moved files.
    pub(in crate::moving) fn check(
        &self,
        mut new: BTreeSet<(String, String)>,
    ) -> Result<(), Problem> {
        let mut links = self.links(&mut new);
        for (from, to) in &new {
            links.entry(from.clone()).or_default().push(to.clone());
        }
        let circles = circles(&links);
        let circle_of = |file: &String| circles.get(file.as_str());
        let new_circles: BTreeSet<&usize> = new
            .iter()
            .filter(|(from, to)| from != to && circle_of(from) == circle_of(to))
            .filter_map(|(from, _)| circle_of(from))
            .collect();
        if new_circles.is_empty() {
            return Ok(());
        }
        let is_in_one = |(_, circle): &(&&str, &usize)| new_circles.contains(circle);
        let starts: BTreeSet<&str> =
            circles.iter().filter(is_in_one).map(|(file, _)| *file).collect();
        let files = with_packages(reachable(&links, &starts));
        let after = self.modules(&files, true);
        let failed: Vec<(&str, Failure)> = starts
            .iter()
            .filter_map(|start| Some((*start, first_failure(&after, start)?)))
            .collect();
        if failed.is_empty() {
            return Ok(());
        }
        let old_places: BTreeMap<&str, &str> =
            self.moved.iter().map(|(old, new)| (*new, *old)).collect();
        let old_of = |file: &str| (*old_places.get(file).unwrap_or(&file)).to_owned();
        let before =
            self.modules(&with_packages(files.iter().map(|file| old_of(file)).collect()), false);
        let is_new = |(start, _): &&(&str, Failure)| {
            let old = old_of(start);
            before.contains_key(&old) && first_failure(&before, &old).is_none()
                || self.is_new == Some(*start)
        };
        failed.iter().find(is_new).map_or(Ok(()), |(start, it)| {
            let start =
                if *start == it.to { String::new() } else { format!(", if {start} is loaded first") };
            refuse(format!(
                "{}:{} takes {} from {}, which would still be loading then{start}. Python can't load files that need each other in a circle.",
                it.from, it.line, it.name, it.to
            ))
        })
    }

    /// As they are after the move. Those of moved files are added to `new`.
    fn links(&self, new: &mut BTreeSet<(String, String)>) -> Links {
        let rows: Vec<(String, String)> = self.ask.list(
            "SELECT i.file_path, i.resolved_path FROM files f
             CROSS JOIN imports i ON i.file_path = f.path
             WHERE f.language = 'python' AND i.resolved_path IS NOT NULL AND i.is_type_only = 0
               AND i.kind <> 'lazy'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        let with_packages = |from: &String, to: &String| {
            let packages = packages_of(to).into_iter().filter(|package| package != from);
            packages.map(|package| (from.clone(), package)).collect::<Vec<_>>()
        };
        let packages: Vec<(String, String)> =
            new.iter().flat_map(|(from, to)| with_packages(from, to)).collect();
        new.extend(packages);
        let place_of = |path: String| match self.moved.get(path.as_str()) {
            Some(place) => ((*place).to_owned(), true),
            None => (path, false),
        };
        let mut links = Links::default();
        for (from, to) in rows {
            let ((from, is_from_moved), (to, is_to_moved)) = (place_of(from), place_of(to));
            let packages = with_packages(&from, &to);
            if is_from_moved || is_to_moved {
                new.extend(packages.iter().cloned());
                new.insert((from.clone(), to.clone()));
            }
            let own = links.entry(from).or_default();
            own.extend(packages.into_iter().map(|(_, package)| package));
            own.push(to);
        }
        links
    }

    fn modules(&self, files: &BTreeSet<String>, is_after: bool) -> FxHashMap<String, Module> {
        let read = |file: &str| codemap_disk::read_to_string(&self.root.join(file)).ok();
        let texts: Vec<(&String, String)> = files
            .iter()
            .filter(|file| is_after || self.is_new != Some(file.as_str()))
            .filter_map(|file| {
                if !is_after {
                    return Some((file, read(file)?));
                }
                let changed = self.texts.get(file.as_str()).map(|text| (*text).to_owned());
                Some((file, changed.or_else(|| self.planned.look(|| read(file)))?))
            })
            .collect();
        let codes: Vec<Code> =
            texts.into_par_iter().filter_map(|(file, text)| Code::of(file, text)).collect();
        codes.iter().map(|code| (code.path.clone(), self.module(code, is_after))).collect()
    }

    fn module(&self, code: &Code, is_after: bool) -> Module {
        let find = |module: &str| {
            let target = if is_after {
                self.planned.look(|| self.after.find(&code.path, module))
            } else {
                self.before.find(&code.path, module)
            };
            match target {
                Target::File(path) => Some(path),
                _ => None,
            }
        };
        let mut steps: Vec<(usize, Step)> = Vec::new();
        for import in &code.layout.imports {
            let is_running = code
                .places
                .imports
                .iter()
                .any(|it| import.place.contains(&it.name.start) && it.when == When::Loading);
            if !is_running {
                continue;
            }
            let statement = code.statement_at(import.place.start);
            let is_guarded =
                statement.is_some_and(|at| code.at(&code.statement(at).place).starts_with("try"));
            let line = code.line(import.place.start);
            let at = import.place.start;
            if let Some(module) = import.module.as_ref().map(|module| code.at(module)) {
                let dot = if module.ends_with('.') { "" } else { "." };
                let names = import
                    .names
                    .iter()
                    .map(|name| code.at(&name.name))
                    .map(|name| (name.to_owned(), find(&format!("{module}{dot}{name}"))));
                let names = names.collect();
                steps.push((at, Step::Import { target: find(module), names, line, is_guarded }));
            } else {
                for name in &import.names {
                    let target = find(code.at(&name.name));
                    let names = Vec::new();
                    steps.push((at, Step::Import { target, names, line, is_guarded }));
                }
            }
        }
        let bound = code
            .places
            .names
            .iter()
            .filter(|it| it.is_bound && it.scope == Some(0) && it.when == When::Loading);
        for it in bound {
            // A function has its name only behind its last line, but nothing in it runs
            // before that.
            steps.push((it.place.end, Step::Bind(code.at(&it.place).to_owned())));
        }
        steps.sort_by_key(|(at, _)| *at);
        Module { steps: steps.into_iter().map(|(_, step)| step).collect() }
    }
}

fn first_failure(modules: &FxHashMap<String, Module>, start: &str) -> Option<Failure> {
    let mut run = Run { modules, names: FxHashMap::default(), done: FxHashSet::default() };
    run.load(start).err().map(|failure| *failure)
}

impl Run<'_> {
    fn load(&mut self, file: &str) -> Result<(), Box<Failure>> {
        for package in packages_of(file) {
            self.run(&package)?;
        }
        self.run(file)
    }

    fn run(&mut self, file: &str) -> Result<(), Box<Failure>> {
        let Some((file, module)) = self.modules.get_key_value(file) else { return Ok(()) };
        if self.names.contains_key(&**file) {
            return Ok(());
        }
        self.names.insert(file, FxHashSet::default());
        for step in &module.steps {
            match step {
                Step::Bind(name) => {
                    self.names.entry(file).or_default().insert(name);
                }
                Step::Import { target, names, line, is_guarded } => {
                    let done = self.import(file, target.as_deref(), names, *line);
                    if !is_guarded {
                        done?;
                    }
                }
            }
        }
        self.done.insert(file);
        Ok(())
    }

    fn import(
        &mut self,
        file: &str,
        target: Option<&str>,
        names: &[(String, Option<String>)],
        line: u32,
    ) -> Result<(), Box<Failure>> {
        if let Some(target) = target {
            self.load(target)?;
        }
        for (name, module) in names {
            if let Some(module) = module {
                self.load(module)?;
                continue;
            }
            let Some(target) = target.filter(|_| name != "*") else { continue };
            // `sys.modules` has a package from its first line on, so a file can take
            // from one that isn't done.
            let is_there = self.done.contains(target)
                || self.names.get(target).is_none_or(|names| names.contains(&**name));
            if !is_there {
                return Err(Box::new(Failure {
                    from: file.to_owned(),
                    line,
                    to: target.to_owned(),
                    name: name.clone(),
                }));
            }
        }
        Ok(())
    }
}

/// `a/__init__.py` and `a/b/__init__.py` for `a/b/c.py`: Python loads them first.
fn packages_of(file: &str) -> Vec<String> {
    let folders = file.match_indices('/').map(|(slash, _)| &file[..=slash]);
    folders.map(|folder| format!("{folder}__init__.py")).filter(|it| it != file).collect()
}

/// Also the packages around each file.
fn with_packages(mut files: BTreeSet<String>) -> BTreeSet<String> {
    let packages: Vec<String> = files.iter().flat_map(|file| packages_of(file)).collect();
    files.extend(packages);
    files
}

fn reachable(links: &Links, starts: &BTreeSet<&str>) -> BTreeSet<String> {
    let mut found: BTreeSet<String> = starts.iter().map(|start| (*start).to_owned()).collect();
    let mut open: Vec<&str> = starts.iter().copied().collect();
    while let Some(file) = open.pop() {
        for next in links.get(file).into_iter().flatten() {
            if found.insert(next.clone()) {
                open.push(next);
            }
        }
    }
    found
}

/// Files with the same number import each other, over whatever way.
///
/// The first pass puts each file behind all those that it leads to. The second one goes
/// the links backwards, from the last file on.
fn circles(links: &Links) -> BTreeMap<&str, usize> {
    let mut back: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (from, targets) in links {
        for to in targets {
            back.entry(to).or_default().push(from);
        }
    }
    let mut order: Vec<&str> = Vec::new();
    let mut seen: FxHashSet<&str> = FxHashSet::default();
    for start in links.keys() {
        let mut open = vec![(start.as_str(), false)];
        while let Some((file, is_done)) = open.pop() {
            if is_done {
                order.push(file);
            } else if seen.insert(file) {
                open.push((file, true));
                let next = links.get(file).into_iter().flatten();
                open.extend(next.map(|next| (next.as_str(), false)));
            }
        }
    }
    let mut circles: BTreeMap<&str, usize> = BTreeMap::new();
    for (number, start) in order.into_iter().rev().enumerate() {
        let mut open = vec![start];
        while let Some(file) = open.pop() {
            if circles.contains_key(file) {
                continue;
            }
            circles.insert(file, number);
            open.extend(back.get(file).into_iter().flatten());
        }
    }
    circles
}
