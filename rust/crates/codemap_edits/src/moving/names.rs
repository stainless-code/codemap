//! The names of modules that a move changes.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use codemap_modules::paths::{folder_of, join, name_of};
use codemap_modules::{Example, ImportKind, Modules, Unnamed, is_given_after_move};
use codemap_project::paths::way;
use rayon::prelude::*;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};

use super::answer::{ChangedName, LeftAlone, MovedFile};
use super::mentions::is_code;
use super::plan::Plan;
use super::read::{File, Name};
use crate::ask::Ask;
use crate::module_names::By;
use crate::rows::Row;

pub(super) struct Names<'a> {
    pub(super) ask: &'a Ask<'a>,
    /// The real folder of the project.
    pub(super) root: &'a Path,
    pub(super) plan: &'a Plan,
    pub(super) before: &'a Modules,
    pub(super) after: &'a Modules,
}

#[derive(Default)]
pub(super) struct Found {
    /// For the files as they are before the move.
    pub(super) rows: Vec<Row>,
    pub(super) changed: Vec<ChangedName>,
    pub(super) left_alone: Vec<LeftAlone>,
    /// Every name of a module in the files that were read: file, line, column.
    pub(super) known: FxHashSet<(String, u32, u32)>,
    /// Names such as `@/lib/a` that led to a moved file, and lead there no more.
    pub(super) lost: BTreeMap<String, String>,
}

/// What becomes of a name.
enum Then {
    Stays,
    Becomes(String),
    LeftAlone(String),
}

impl Names<'_> {
    pub(super) fn find(&self) -> Found {
        let root = self.root;
        let targets = self.targets();
        let unrelated = self.unrelated(&targets);
        let files: Vec<File> = self
            .files_to_read(&targets)
            .into_par_iter()
            .filter_map(|path| File::read(root, path))
            .collect();
        let mut found = Found::default();
        for file in &files {
            let unrelated = unrelated.get(&file.path).filter(|_| !self.plan.moves(&file.path));
            for name in &file.names {
                found.known.insert((file.path.clone(), name.line, name.column));
                if unrelated.is_some_and(|names| names.contains(&name.text)) {
                    continue;
                }
                self.decide(file, name, &mut found);
            }
        }
        found
    }

    /// Names that a framework gives by the place of a file, and that nobody can
    /// use after the move.
    pub(super) fn no_longer_given(&self) -> Vec<LeftAlone> {
        let given: Vec<(String, u32, String, String, String)> = self.ask.list(
            "SELECT p.file_path, p.line, p.local_name, p.imported_name, i.resolved_path
             FROM imports i CROSS JOIN import_specifiers p ON p.import_id = i.id
             WHERE i.kind = 'given'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
        );
        if given.is_empty() {
            return Vec::new();
        }
        let configs = self.ask.texts("SELECT path FROM files WHERE path GLOB '*nuxt.config.*'", []);
        let is_lost = |(_, _, _, export, target): &(_, _, _, String, String)| {
            self.plan.moves(target)
                && !is_given_after_move(&configs, export, target, self.plan.place_of(target))
        };
        let leave =
            |(file, line, name, _, target): (String, u32, String, String, String)| LeftAlone {
                file_path: self.plan.place_of(&file).to_owned(),
                line_start: line,
                text: name,
                reason: format!("Nuxt gives this name because of the place of {target}"),
            };
        given.into_iter().filter(is_lost).map(leave).collect()
    }

    fn decide(&self, file: &File, name: &Name, found: &mut Found) {
        let place = self.plan.place_of(&file.path);
        let mut leave = |text: &str, reason: String| {
            found.left_alone.push(LeftAlone {
                file_path: place.to_owned(),
                line_start: name.line,
                text: text.to_owned(),
                reason,
            });
        };
        let new_name = match self.after_move(&file.path, name) {
            Then::Stays => {
                if let Some(package) = self.lost_dependency(&file.path, name) {
                    let reason = format!("no package.json around the new place names {package}");
                    leave(&name.text, reason);
                }
                return;
            }
            Then::LeftAlone(reason) => return leave(&name.text, reason),
            Then::Becomes(new_name) => new_name,
        };
        if let By::Import(kind) = name.by
            && !is_way(&name.text)
            && is_code(&file.path)
            && let Some(target) = self.before.resolve(&file.path, &name.text, kind)
            && self.plan.moves(&target)
        {
            let text = name.text.split('?').next().unwrap_or(&name.text);
            found.lost.insert(text.to_owned(), target);
        }
        let Some((written, quote)) = name.written.as_ref().filter(|_| file.is_utf8) else {
            let why = if file.is_utf8 { "it isn't one text" } else { "the file isn't UTF-8" };
            return leave(&name.text, format!("it should be {new_name}, but {why}"));
        };
        if self.leaves_its_package(&file.path, name) {
            leave(&new_name, "it leads out of its package now".to_owned());
        }
        found.changed.push(ChangedName {
            file_path: place.to_owned(),
            line_start: name.line,
            before: name.text.clone(),
            after: new_name.clone(),
        });
        let row = json!({
            "file_path": file.path,
            "line_start": name.line,
            "column_start": name.column,
            "before_pattern": written,
            "after_pattern": quote.escape(&new_name),
            "if_hash": file.hash,
        });
        if let Value::Object(row) = row {
            found.rows.push(row);
        }
    }

    /// A package that only the `package.json` of the old place has.
    fn lost_dependency<'n>(&self, file: &str, name: &'n Name) -> Option<&'n str> {
        let place = self.plan.place_of(file);
        if place == file || !matches!(name.by, By::Import(_)) {
            return None;
        }
        let package = self.before.declared_package(file, &name.text)?;
        self.after.declared_package(place, &name.text).is_none().then_some(package)
    }

    /// A relative import into another package compiles only if the settings of the
    /// first one allow it.
    fn leaves_its_package(&self, file: &str, name: &Name) -> bool {
        let By::Import(kind) = name.by else { return false };
        let Some(target) =
            self.before.resolve(file, &name.text, kind).filter(|_| is_way(&name.text))
        else {
            return false;
        };
        let (place, new_target) = (self.plan.place_of(file), self.plan.place_of(&target));
        self.before.package_folder(file) == self.before.package_folder(&target)
            && self.after.package_folder(place) != self.after.package_folder(new_target)
    }

    fn after_move(&self, file: &str, name: &Name) -> Then {
        match name.by {
            By::Import(kind) => self.import_after_move(file, &name.text, kind),
            By::Path => self.path_after_move(file, &name.text),
            By::UnknownBase => {
                let led = self.before.resolve(file, &name.text, ImportKind::Import);
                if led.is_some_and(|path| self.plan.moves(&path)) {
                    Then::LeftAlone("codemap doesn't know where this path starts".to_owned())
                } else {
                    Then::Stays
                }
            }
        }
    }

    fn import_after_move(&self, file: &str, name: &str, kind: ImportKind) -> Then {
        let place = self.plan.place_of(file);
        let Some(target) = self.before.resolve(file, name, kind) else {
            // Only a way through the folders changes with the file.
            let changes = is_way(name) && folder_of(file) != folder_of(place);
            return if self.seems_to_mean_one(file, name) {
                Then::LeftAlone(
                    "codemap can't follow it, and it may lead to a moved file".to_owned(),
                )
            } else if changes {
                Then::LeftAlone("it leads to no file".to_owned())
            } else {
                Then::Stays
            };
        };
        let new_target = self.plan.place_of(&target);
        let example = Example { file, specifier: name, target: &target };
        let is_lost = self.before.is_path_in_package(file, name, &target)
            && !self.after.is_path_in_package(place, name, new_target);
        if !is_lost && self.after.resolve(place, name, kind).as_deref() == Some(new_target) {
            // `../../src/a` leads from `src/lib` to `src/a` too, but nobody writes it.
            let is_short = is_way(name)
                && place != file
                && self.before.name_like(example, file, &target, kind).as_deref() == Ok(name);
            let shorter = is_short
                .then(|| self.after.name_like(example, place, new_target, kind))
                .and_then(Result::ok);
            return shorter.filter(|it| it != name).map_or(Then::Stays, Then::Becomes);
        }
        match self.after.name_like(example, place, new_target, kind) {
            Ok(new_name) => Then::Becomes(new_name),
            Err(why) => Then::LeftAlone(why_left_alone(why, new_target)),
        }
    }

    /// An import that the resolver can't follow, with the path of a moved file or
    /// with its end behind an alias: `~/lib/a`, if nobody says what `~` is.
    fn seems_to_mean_one(&self, file: &str, name: &str) -> bool {
        let is_it = |means: &dyn Fn(&str) -> bool| {
            self.plan.files.iter().any(|moved| {
                let stem = without_ending(&moved.from);
                means(stem) || stem.strip_suffix("/index").is_some_and(means)
            })
        };
        if is_way(name) {
            let path = join(folder_of(file), name);
            let stem = without_ending(&path);
            return is_it(&|moved| moved == stem);
        }
        let is_alias = name.starts_with(['~', '#', '$', '/']) || name.starts_with("@/");
        let Some((_, end)) = name.split_once('/').filter(|(_, end)| is_alias && !end.is_empty())
        else {
            return false;
        };
        let end = without_ending(end);
        is_it(&|moved| {
            moved.strip_suffix(end).is_some_and(|rest| rest.is_empty() || rest.ends_with('/'))
        })
    }

    /// The way to a file or a folder needs no resolver.
    fn path_after_move(&self, file: &str, name: &str) -> Then {
        let path = name.split(['?', '#']).next().unwrap_or(name);
        if path.is_empty() || path.starts_with('/') || path.contains(':') {
            return Then::Stays;
        }
        let place = self.plan.place_of(file);
        let target = join(folder_of(file), path);
        let is_file = self.root.join(&target).is_file();
        if !is_file && !self.root.join(&target).is_dir() {
            // `./worker.js` for `worker.ts`
            let with_dot =
                if path.starts_with('.') { path.to_owned() } else { format!("./{path}") };
            return self.import_after_move(file, &with_dot, ImportKind::Import);
        }
        let end = if path.ends_with('/') { "/" } else { "" };
        let new_target = self.plan.place_of_any(target.trim_end_matches('/'));
        if join(folder_of(place), path) == format!("{new_target}{end}") {
            return Then::Stays;
        }
        let folder = codemap_project::paths::resolve(self.root, folder_of(place));
        let way = way(&folder, &self.root.join(&new_target));
        let way = if way.is_empty() { ".".to_owned() } else { way };
        let is_whole = !path.starts_with('.') || way == "." || way.split('/').next() == Some("..");
        let start = if is_whole { "" } else { "./" };
        Then::Becomes(format!("{start}{way}{end}{}", &name[path.len()..]))
    }

    /// Those that import a moved file or are one, and those that may name one in
    /// a way that the index doesn't know.
    fn files_to_read(&self, targets: &[String]) -> Vec<String> {
        let targets = json!(targets).to_string();
        let mut files: FxHashSet<String> = self
            .ask
            .texts(
                "SELECT file_path FROM imports
                 WHERE kind <> 'given' AND resolved_path IN (SELECT value FROM json_each(?1))
                 UNION SELECT file_path FROM exports
                 WHERE re_export_resolved_path IN (SELECT value FROM json_each(?1))
                 UNION SELECT file_path FROM dynamic_imports
                 WHERE resolved_path IN (SELECT value FROM json_each(?1))",
                [&targets],
            )
            .into_iter()
            .collect();
        files.extend(self.plan.files.iter().map(|file| file.from.clone()));
        let unknown: Vec<(String, String)> = self.ask.list(
            "SELECT file_path, source FROM imports WHERE resolved_path IS NULL
             UNION SELECT file_path, re_export_source FROM exports
             WHERE re_export_resolved_path IS NULL AND re_export_source <> ''
             UNION SELECT file_path, source_text FROM dynamic_imports
             WHERE resolved_path IS NULL AND source_kind IN ('literal', 'type')",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        let unknown = unknown.into_iter();
        files.extend(
            unknown.filter(|(file, name)| self.seems_to_mean_one(file, name)).map(|(file, _)| file),
        );
        let others = self.ask.texts(
            "SELECT path FROM files WHERE language IN
             ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro')",
            [],
        );
        let (root, moved) = (self.root, &self.plan.files);
        let others: Vec<String> = others
            .into_par_iter()
            .filter(|path| !files.contains(path) && may_name_one(root, path, moved))
            .collect();
        files.extend(others);
        let mut files: Vec<String> = files.into_iter().collect();
        files.sort_unstable();
        files
    }

    /// Names in each file that lead to none of these files, as the index says. To
    /// ask the resolver about all names of a large project would take many seconds.
    fn unrelated(&self, targets: &[String]) -> FxHashMap<String, FxHashSet<String>> {
        let targets: FxHashSet<&str> = targets.iter().map(String::as_str).collect();
        let known: Vec<(String, String, String)> = self.ask.list(
            "SELECT file_path, source, resolved_path FROM imports
             WHERE resolved_path IS NOT NULL AND kind <> 'given'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        );
        let mut unrelated: FxHashMap<String, FxHashSet<String>> = FxHashMap::default();
        let mut related = Vec::new();
        for (file, name, target) in known {
            if targets.contains(&*target) {
                related.push((file, name));
            } else {
                unrelated.entry(file).or_default().insert(name);
            }
        }
        // `import` and `require` can lead to two files.
        for (file, name) in related {
            if let Some(names) = unrelated.get_mut(&file) {
                names.remove(&name);
            }
        }
        unrelated
    }

    /// The moved files, and those that a new neighbour could stand in front of:
    /// `./lib` means `lib.ts` before `lib/index.ts`.
    fn targets(&self) -> Vec<String> {
        let mut targets: Vec<String> =
            self.plan.files.iter().map(|file| file.from.clone()).collect();
        let new: FxHashSet<&str> =
            self.plan.files.iter().map(|file| without_ending(&file.to)).collect();
        let is_beside = |path: &String| {
            let stem = without_ending(path);
            new.contains(stem) || stem.strip_suffix("/index").is_some_and(|it| new.contains(it))
        };
        targets.extend(self.ask.texts("SELECT path FROM files", []).into_iter().filter(is_beside));
        targets
    }
}

/// `src/a` for `src/a.test.ts` too, which is more than enough.
fn without_ending(path: &str) -> &str {
    let name = name_of(path);
    let end = name.get(1..).and_then(|rest| rest.find('.')).map_or(0, |dot| name.len() - dot - 1);
    &path[..path.len() - end]
}

fn is_way(name: &str) -> bool {
    name.starts_with("./") || name.starts_with("../")
}

fn why_left_alone(why: Unnamed, target: &str) -> String {
    match why {
        Unnamed::Fixed => {
            format!(
                "a package.json, a tsconfig or the workspace says where this name leads, and the file is {target} now"
            )
        }
        Unnamed::NoName => format!("no name leads from here to {target}"),
    }
}

fn may_name_one(root: &Path, path: &str, moved: &[MovedFile]) -> bool {
    const WORDS: [&str; 7] =
        ["ock", "Actual", "resolve", "new URL", "import(", "declare module", "<reference"];
    let Ok(bytes) = fs::read(root.join(path)) else { return false };
    let text = String::from_utf8_lossy(&bytes);
    let has_name = |file: &MovedFile| {
        let stem = without_ending(&file.from);
        let name = name_of(stem);
        text.contains(if name == "index" { name_of(folder_of(stem)) } else { name })
    };
    WORDS.iter().any(|word| text.contains(word)) && moved.iter().any(has_name)
}
