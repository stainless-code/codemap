//! The imports in Python that a move changes. Each new name is asked of the
//! resolver, as the project will be after the move.

mod code;
mod loading;
mod through_packages;

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::ops::Range;
use std::path::Path;
use std::sync::Arc;

use codemap_modules::paths::{folder_of, name_of};
use codemap_modules::{
    LanguageModules as _, Planned, PythonModules, Target, folders_on_search_path,
};
use codemap_project::Config;
use codemap_python::{ImportStatement, NamePlace, import_statements, is_name};
use codemap_text::{Lines, count, hash, js};
use rayon::prelude::*;
use rustc_hash::FxHashSet;
use serde_json::{Value, json};

use super::answer::{ChangedName, LeftAlone};
use super::plan::{Plan, refuse};
use crate::Problem;
use crate::apply::with_edits;
use crate::ask::Ask;
use crate::line_edits::Claim;
use crate::rows::Row;
pub(super) use code::Code;
pub(super) use loading::Loading;

pub(super) struct Python<'a> {
    root: &'a Path,
    plan: &'a Plan,
    before: PythonModules,
    after: PythonModules,
    planned: Arc<Planned>,
    /// The files to read, with the modules that the index has for each line.
    files: BTreeMap<String, FxHashSet<(u32, String)>>,
    /// Who imports a moved file, and which one.
    users: BTreeSet<(String, String)>,
}

#[derive(Default)]
pub(super) struct Found {
    /// For the files as they are before the move.
    pub(super) rows: Vec<Row>,
    pub(super) changed: Vec<ChangedName>,
    pub(super) left_alone: Vec<LeftAlone>,
    /// Modules that have another name after the move, with their files today.
    pub(super) lost: BTreeMap<String, String>,
    /// What the changed files will be, by their new places.
    texts: BTreeMap<String, String>,
}

/// One file while its imports are looked at.
struct File<'a> {
    path: &'a str,
    /// After the move.
    place: &'a str,
    text: &'a str,
    hash: String,
    lines: Lines,
    modules: &'a FxHashSet<(u32, String)>,
}

/// What an import statement becomes.
#[derive(Default)]
struct Edits {
    texts: Vec<(Range<usize>, String)>,
    /// The old name of a module and the new one.
    names: Vec<(String, String)>,
    left_alone: Vec<(String, String)>,
}

impl<'a> Python<'a> {
    /// Nothing for a move without a file in Python.
    pub(super) fn new(
        ask: &Ask,
        config: &Config,
        root: &'a Path,
        plan: &'a Plan,
    ) -> Result<Option<Self>, Problem> {
        if !config.languages.python {
            return Ok(None);
        }
        let all = ask.texts("SELECT path FROM files WHERE language = 'python'", []);
        let moved: Vec<String> = all.into_iter().filter(|path| plan.moves(path)).collect();
        if moved.is_empty() {
            return Ok(None);
        }
        let mut files: BTreeMap<String, FxHashSet<(u32, String)>> = BTreeMap::new();
        files.extend(moved.into_iter().map(|path| (path, FxHashSet::default())));
        let imports: Vec<(String, u32, String, Option<String>)> = ask.list(
            "SELECT i.file_path, i.line_number, i.source, i.resolved_path
             FROM files f CROSS JOIN imports i ON i.file_path = f.path
             WHERE f.language = 'python'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        );
        let mut users = BTreeSet::new();
        for (file, .., target) in &imports {
            if let Some(target) = target.as_ref().filter(|target| plan.moves(target)) {
                files.entry(file.clone()).or_default();
                users.insert((file.clone(), target.clone()));
            }
        }
        for (file, line, source, _) in imports {
            if let Some(modules) = files.get_mut(&file) {
                modules.insert((line, source));
            }
        }

        let manifests = codemap_index::python_manifests(config);
        let on_path = folders_on_search_path(ask.db)?;
        let planned = Arc::new(plan.planned(root));
        let after = planned.look(|| {
            let places = manifests.iter().map(|path| plan.place_of(path).to_owned());
            PythonModules::new(root, &places.collect::<Vec<_>>())
        });
        let on_new_path = on_path.iter().map(|(file, folders)| {
            let folders = folders.iter().map(|folder| plan.place_of_any(folder)).collect();
            (plan.place_of(file).to_owned(), folders)
        });
        after.add_folders(on_new_path.collect());
        let before = PythonModules::new(root, &manifests);
        before.add_folders(on_path);
        Ok(Some(Self { root, plan, before, after, planned, files, users }))
    }

    /// Or why Python couldn't load the files any more.
    pub(super) fn find(&self, ask: &Ask) -> Result<Found, Problem> {
        self.check_installed()?;
        let files: Vec<_> = self.files.iter().collect();
        let mut all = Found::default();
        let found: Vec<Found> =
            files.into_par_iter().map(|(path, modules)| self.look_into(path, modules)).collect();
        for found in found {
            all.rows.extend(found.rows);
            all.changed.extend(found.changed);
            all.left_alone.extend(found.left_alone);
            all.texts.extend(found.texts);
        }
        let through_packages = self.through_packages(ask, &all.left_alone);
        all.left_alone.extend(through_packages);
        all.lost = self.lost_names();
        let moved = self.files.keys().filter(|path| self.plan.moves(path));
        let loading = Loading {
            ask,
            root: self.root,
            before: &self.before,
            after: &self.after,
            planned: &self.planned,
            moved: moved.map(|path| (&**path, self.plan.place_of(path))).collect(),
            texts: all.texts.iter().map(|(path, text)| (&**path, &**text)).collect(),
            is_new: None,
        };
        loading.check(BTreeSet::new())?;
        Ok(all)
    }

    /// A module that leaves the package, although files of the package need it.
    fn check_installed(&self) -> Result<(), Problem> {
        let is_there = |file: &str| {
            let place = self.plan.place_of(file);
            self.planned.look(|| self.after.package_with_file(place).is_some())
        };
        let leaving: BTreeSet<&String> = self
            .users
            .iter()
            .map(|(_, target)| target)
            .filter(|target| self.before.package_with_file(target).is_some() && !is_there(target))
            .collect();
        let needy = self.users.iter().find(|(user, target)| {
            leaving.contains(target)
                && self.before.package_with_file(user).is_some()
                && is_there(user)
        });
        needy.map_or(Ok(()), |(user, target)| {
            not_installed(self.plan.place_of(user), self.plan.place_of(target))
        })
    }

    fn look_into(&self, path: &str, modules: &FxHashSet<(u32, String)>) -> Found {
        let place = self.plan.place_of(path);
        let mut found = Found::default();
        let mut leave = |line_start: u32, text: String, reason: String| {
            found.left_alone.push(LeftAlone {
                file_path: place.to_owned(),
                line_start,
                text,
                reason,
            });
        };
        let Ok(text) = fs::read(self.root.join(path)).map(String::from_utf8) else { return found };
        let Ok(text) = text else {
            leave(1, path.to_owned(), "the file isn't UTF-8, check its imports".to_owned());
            return found;
        };
        let Some(statements) = import_statements(&text) else {
            leave(1, path.to_owned(), "it has a syntax error, check its imports".to_owned());
            return found;
        };
        let file =
            File { path, place, text: &text, hash: hash(&text), lines: Lines::of(&text), modules };
        let mut claims: Vec<Claim> = Vec::new();
        for statement in &statements {
            let line = file.line_of(statement.place.start);
            let edits = match &statement.module {
                Some(module) => self.look_at_from(&file, statement, module),
                None => self.look_at_import(&file, statement),
            };
            claims.extend(
                edits
                    .texts
                    .iter()
                    .map(|(place, after)| Claim { place: place.clone(), after: after.clone() }),
            );
            found.rows.extend(edits.texts.into_iter().map(|(place, new)| file.row(place, &new)));
            found.changed.extend(edits.names.into_iter().map(|(before, after)| ChangedName {
                file_path: place.to_owned(),
                line_start: line,
                before,
                after,
            }));
            for (text, reason) in edits.left_alone {
                found.left_alone.push(LeftAlone {
                    file_path: place.to_owned(),
                    line_start: line,
                    text,
                    reason,
                });
            }
        }
        if !claims.is_empty() {
            claims.sort_by_key(|claim| claim.place.start);
            found.texts.insert(place.to_owned(), with_edits(&text, &claims));
        }
        found
    }

    /// `import a.b as c, d`
    fn look_at_import(&self, file: &File, statement: &ImportStatement) -> Edits {
        let mut edits = Edits::default();
        for alias in &statement.names {
            let name = &file.text[alias.name.clone()];
            let Some(new) = self.new_name(file, name) else { continue };
            let new = match new {
                Ok(new) => new,
                Err(reason) => {
                    edits.left_alone.push((name.to_owned(), reason));
                    continue;
                }
            };
            if let Some(local) = &alias.local {
                let is_named_twice =
                    file.text[local.clone()] == *new && !is_package_file(file.place);
                let place = if is_named_twice { alias.whole() } else { alias.name.clone() };
                edits.texts.push((place, new.clone()));
            } else if !name.contains('.') && statement.names.len() == 1 {
                // The rest of the file goes on to call it `d`.
                let text = match new.rsplit_once('.') {
                    Some((package, last)) if last == name => {
                        format!("from {package} import {last}")
                    }
                    Some((package, last)) => format!("from {package} import {last} as {name}"),
                    None => format!("import {new} as {name}"),
                };
                edits.texts.push((statement.place.clone(), text));
            } else {
                let reason = format!("it should be {new}, here and wherever the file uses it");
                edits.left_alone.push((name.to_owned(), reason));
                continue;
            }
            edits.names.push((name.to_owned(), new));
        }
        edits
    }

    /// `from a import b, c`: `b` can be a module of its own, with another new place
    /// than `a`.
    fn look_at_from(
        &self,
        file: &File,
        statement: &ImportStatement,
        module: &Range<usize>,
    ) -> Edits {
        let mut edits = Edits::default();
        let from = &file.text[module.clone()];
        let line = file.line_of(statement.place.start);
        let written = |alias: &NamePlace| &file.text[alias.name.clone()];
        let is_module = |alias: &&NamePlace| {
            file.modules.contains(&(line, join(from, written(alias)).into_owned()))
        };
        let modules: Vec<&NamePlace> = statement.names.iter().filter(is_module).collect();
        let mut wrong = Vec::new();
        for alias in &modules {
            match self.new_name(file, &join(from, written(alias))) {
                None => {}
                Some(Ok(new)) => wrong.push((*alias, new)),
                Some(Err(reason)) => {
                    edits.left_alone.push((join(from, written(alias)).into_owned(), reason));
                }
            }
        }
        // Whatever isn't a module comes from `a` itself.
        let base = if modules.len() < statement.names.len() {
            match self.new_name(file, from) {
                None => from.to_owned(),
                Some(Ok(new)) => new,
                Some(Err(reason)) => {
                    edits.left_alone.push((from.to_owned(), reason));
                    return edits;
                }
            }
        } else if let (true, Some((_, new))) = (wrong.len() == modules.len(), wrong.first()) {
            split(new).map_or_else(|| from.to_owned(), |(package, _)| package.to_owned())
        } else {
            from.to_owned()
        };
        if base != from {
            edits.texts.push((module.clone(), base.clone()));
            if modules.len() < statement.names.len() {
                edits.names.push((from.to_owned(), base.clone()));
            }
        }
        // With another `a`, the right ones can be wrong.
        let mut removed = Vec::new();
        for alias in modules {
            let (name, old) = (written(alias), join(from, written(alias)));
            let Some(target) = self.target_of(file, &old) else { continue };
            if self.leads(file, &join(&base, name), &target) {
                if base != from && !edits.names.iter().any(|(before, _)| before == from) {
                    edits.names.push((old.into_owned(), join(&base, name).into_owned()));
                }
                continue;
            }
            let new = wrong.iter().find(|(one, _)| *one == alias).map(|(_, new)| new.clone());
            let new = new.unwrap_or_else(|| old.clone().into_owned());
            let (package, last) = split(&new).unwrap_or(("", &new));
            let local = alias.local.clone().map(|local| &file.text[local]);
            let shown = match local.unwrap_or(name) {
                // In a package, `a as a` says that it is offered to others.
                local
                    if local == last && (alias.local.is_none() || !is_package_file(file.place)) =>
                {
                    last.to_owned()
                }
                local => format!("{last} as {local}"),
            };
            let import = if package.is_empty() {
                format!("import {shown}")
            } else {
                format!("from {package} import {shown}")
            };
            if package == base {
                edits.texts.push((alias.whole(), shown));
            } else if statement.names.len() == 1 {
                edits.texts.push((statement.place.clone(), import));
            } else if file.is_alone(&statement.place) {
                removed.push((alias, import));
            } else {
                edits.left_alone.push((old.into_owned(), format!("it should be `{import}`")));
                continue;
            }
            edits.names.push((old.into_owned(), new));
        }
        file.take_out(statement, &removed, &mut edits);
        edits
    }

    /// What `name` has to become, or why nobody knows. Nothing if it stays right.
    fn new_name(&self, file: &File, name: &str) -> Option<Result<String, String>> {
        let Some(target) = self.target_of(file, name) else {
            let is_lost = name.starts_with('.')
                && folder_of(file.path) != folder_of(file.place)
                && self.before.find(file.path, name) == Target::Missing;
            return is_lost.then(|| Err("it leads to no file".to_owned()));
        };
        if self.leads(file, name, &target) {
            return None;
        }
        let Target::File(path) = &target else {
            return Some(Err("it names a package that has another place now".to_owned()));
        };
        let new = self.names_for(file, name, path).find(|new| self.leads(file, new, &target));
        Some(new.ok_or_else(|| format!("no name leads from here to {path}")))
    }

    /// Where `name` has to lead after the move.
    fn target_of(&self, file: &File, name: &str) -> Option<Target> {
        match self.before.find(file.path, name) {
            Target::File(path) => Some(Target::File(self.plan.place_of(&path).to_owned())),
            Target::Folder => Some(Target::Folder),
            _ => None,
        }
    }

    fn leads(&self, file: &File, name: &str, target: &Target) -> bool {
        self.planned.look(|| self.after.find(file.place, name) == *target)
    }

    /// Names for the module in `path`, those written like the old one first.
    fn names_for<'n>(
        &'n self,
        file: &'n File,
        old: &'n str,
        path: &'n str,
    ) -> impl Iterator<Item = String> + 'n {
        let stem = stem_of(path);
        let (starts, outermost) = self.planned.look(|| {
            let starts = self.after.starts(file.place);
            // Python also begins in the folder of a script, but not in a package.
            let is_outside = |start: &&String| {
                let around = self.root.join(folder_of(start));
                !codemap_disk::exists(&around.join("__init__.py"))
            };
            let outermost: Vec<String> = starts.iter().filter(is_outside).cloned().collect();
            (starts, outermost)
        });
        let relative = relative_name(file.place, stem, &outermost);
        let is_relative = old.starts_with('.');
        // The folder where the old name began goes before all others, but not if
        // the module comes into a folder of sources.
        let (old_start, old_source) = match self.before.find(file.path, old) {
            Target::File(path) => {
                let start = stem_of(&path).strip_suffix(&old.replace('.', "/")).map(str::to_owned);
                let source = self.before.sources_around(&path).map(|it| self.plan.place_of_any(it));
                (start.map(|start| start.trim_end_matches('/').to_owned()), source)
            }
            _ => (None, None),
        };
        let new_start = old_start.as_ref().map(|start| self.plan.place_of_any(start));
        let source = self.after.sources_around(path).map(str::to_owned);
        let source = source.filter(|source| old_source.as_ref() != Some(source));
        let starts = source.into_iter().chain(old_start).chain(new_start).chain(starts);
        let absolute: Vec<String> = starts.filter_map(|start| full_name(&start, stem)).collect();
        let (first, last) = if is_relative { (relative, None) } else { (None, relative) };
        first.into_iter().chain(absolute).chain(last)
    }

    /// The full names of the moved modules, as texts have them.
    fn lost_names(&self) -> BTreeMap<String, String> {
        let mut lost = BTreeMap::new();
        for path in self.files.keys().filter(|path| self.plan.moves(path)) {
            let is_it = |name: &String| self.before.find(path, name) == Target::File(path.clone());
            let starts = self.before.starts(path).into_iter();
            let mut names = starts.filter_map(|start| full_name(&start, stem_of(path)));
            // A word alone can mean anything.
            let Some(name) = names.find(is_it).filter(|name| name.contains('.')) else { continue };
            let place = self.plan.place_of(path);
            let stays = self.planned.look(|| self.after.find(place, &name))
                == Target::File(place.to_owned());
            if !stays {
                lost.insert(name, path.clone());
            }
        }
        lost
    }
}

impl File<'_> {
    fn line_of(&self, at: usize) -> u32 {
        self.lines.position(count(at)).line
    }

    fn row(&self, place: Range<usize>, new: &str) -> Row {
        let position = self.lines.position(count(place.start));
        let row = json!({
            "file_path": self.path,
            "line_start": position.line,
            "column_start": position.column,
            "before_pattern": &self.text[place],
            "after_pattern": new,
            "if_hash": self.hash,
        });
        match row {
            Value::Object(row) => row,
            _ => Row::new(),
        }
    }

    /// Whether nothing else stands on the lines of a statement.
    fn is_alone(&self, statement: &Range<usize>) -> bool {
        let start = self.text[..statement.start].rfind('\n').map_or(0, |end| end + 1);
        let rest = self.text[statement.end..].split('\n').next().map_or("", js::trim);
        js::trim(&self.text[start..statement.start]).is_empty()
            && (rest.is_empty() || rest.starts_with('#'))
    }

    /// Takes modules out of an import, and gives each one of its own before it.
    fn take_out(
        &self,
        statement: &ImportStatement,
        removed: &[(&NamePlace, String)],
        edits: &mut Edits,
    ) {
        if removed.is_empty() {
            return;
        }
        let text = self.text;
        let Range { start, .. } = statement.place;
        let line = text[..start].rfind('\n').map_or(0, |end| end + 1);
        let end_of_line = if text.contains("\r\n") { "\r\n" } else { "\n" };
        let next = format!("{end_of_line}{}", &text[line..start]);
        let new = removed.iter().map(|(_, import)| &**import).chain(["from"]);
        let new = new.collect::<Vec<_>>().join(&next);
        edits.texts.push((start..start + "from".len(), new));

        let is_removed = |alias: &&NamePlace| removed.iter().any(|(one, _)| one == alias);
        let (Some(first), Some(last)) = (statement.names.first(), statement.names.last()) else {
            return;
        };
        let list = first.whole().start..last.whole().end;
        if !text[list.clone()].contains('\n') {
            let kept = statement.names.iter().filter(|alias| !is_removed(alias));
            // Names that got another text already keep it.
            let edited = |place: Range<usize>| {
                let edit = edits.texts.iter().find(|(edited, _)| *edited == place);
                edit.map_or_else(|| text[place].to_owned(), |(_, new)| new.clone())
            };
            let kept: Vec<String> = kept.map(|alias| edited(alias.whole())).collect();
            edits.texts.retain(|(place, _)| !list.contains(&place.start));
            edits.texts.push((list, kept.join(", ")));
            return;
        }
        for alias in statement.names.iter().filter(is_removed) {
            let place = alias.whole();
            let rest = &text[place.end..];
            let comma = rest.trim_start_matches([' ', '\t']).starts_with(',');
            let end = if comma { rest.find(',').map_or(0, |at| at + 1) } else { 0 };
            edits.texts.push((place.start..place.end + end, String::new()));
        }
    }
}

/// Whoever installs the project gets `from`, but not the file that it needs now.
pub(super) fn not_installed<T>(from: &str, to: &str) -> Result<T, Problem> {
    refuse(format!("{from} would import {to}, which isn't in the package that others install."))
}

/// `app/tools` for `app/tools.py`, and `app` for `app/__init__.py`.
pub(super) fn stem_of(path: &str) -> &str {
    let stem = path.strip_suffix(".py").or_else(|| path.strip_suffix(".pyi")).unwrap_or(path);
    stem.strip_suffix("/__init__").unwrap_or(stem)
}

fn is_package_file(path: &str) -> bool {
    matches!(name_of(path), "__init__.py" | "__init__.pyi")
}

/// `tools` in `.` is `.tools`, and in `app` it is `app.tools`.
fn join<'n>(package: &str, name: &'n str) -> std::borrow::Cow<'n, str> {
    if package.ends_with('.') { format!("{package}{name}") } else { format!("{package}.{name}") }
        .into()
}

/// `..a.b` is `b` in `..a`, and `..b` is `b` in `..`.
fn split(module: &str) -> Option<(&str, &str)> {
    let (package, name) = module.rsplit_once('.')?;
    let is_only_dots = package.bytes().all(|byte| byte == b'.');
    let package = if is_only_dots { &module[..=package.len()] } else { package };
    (!name.is_empty()).then_some((package, name))
}

/// The name of a module below a folder where names begin.
pub(super) fn full_name(start: &str, stem: &str) -> Option<String> {
    let below = if start.is_empty() || start == "." {
        stem
    } else {
        stem.strip_prefix(start)?.strip_prefix('/')?
    };
    dotted(below).filter(|name| !name.is_empty())
}

/// `a/b` as `a.b`, if Python can write it.
fn dotted(path: &str) -> Option<String> {
    path.split('/').all(is_name).then(|| path.replace('/', "."))
}

/// `..tools` from `app/web/a.py` to `app/tools`. Nothing if the way leads out of the
/// outermost package, where Python doesn't follow it.
pub(super) fn relative_name(file: &str, stem: &str, starts: &[String]) -> Option<String> {
    let mut package = folder_of(file);
    let mut dots = ".".to_owned();
    loop {
        if package == "." || starts.iter().any(|start| start == package) {
            return None;
        }
        if let Some(below) = stem.strip_prefix(package).and_then(|rest| rest.strip_prefix('/')) {
            return dotted(below).map(|name| format!("{dots}{name}"));
        }
        package = folder_of(package);
        dots.push('.');
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_relative_name_stays_in_its_outermost_package() {
        let starts = [String::new(), "src".to_owned()];
        for (file, stem, name) in [
            ("src/app/a.py", "src/app/tools", Some(".tools")),
            ("src/app/web/a.py", "src/app/tools", Some("..tools")),
            ("src/app/a.py", "src/app/web/tools", Some(".web.tools")),
            ("src/app/a.py", "src/other/tools", None),
            ("src/a.py", "src/tools", None),
            ("app/a.py", "app/not-a-name", None),
            ("app/a.py", "app/in/tools", None),
        ] {
            assert_eq!(relative_name(file, stem, &starts).as_deref(), name, "{file} {stem}");
        }
    }
}
