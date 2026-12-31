//! Updates of packages. No file imports a lock file, but whoever imports a
//! package that it brings in another version depends on it.

use std::path::Path;

use codemap_lockfiles::{self as lockfiles, Manifests, Ranges, Unreadable, Update, Version};
use codemap_modules::paths::{folder_of, join, name_of};
use codemap_modules::{compared_fields, imported_name, is_manifest};
use codemap_project::git;
use codemap_project::paths::is_below;
use codemap_text::did_you_mean;
use indexmap::IndexSet;
use rusqlite::Connection;
use rustc_hash::FxHashMap;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::named::{self, Named};
use super::{AffectedProject, AffectedQuestion, GoneImporters};
use crate::Problem;
use crate::sql::{has_rows, is_zero, json, rows};
use crate::words::{by_count, count};

/// How many are named, in a sentence and in a list.
const NAMED: usize = 3;
const ASKED: [&str; 4] =
    ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
/// They say something to people or to npm, and nothing to the code.
const WITHOUT_EFFECT: [&str; 12] = [
    "version",
    "description",
    "keywords",
    "author",
    "contributors",
    "license",
    "homepage",
    "repository",
    "bugs",
    "funding",
    "private",
    "files",
];

/// A package that is there in another version now, or that somebody asks about.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct PackageUpdate {
    /// As the `package.json` calls it.
    pub package: String,
    /// The folder of that `package.json`, `.` for the project itself.
    pub folder: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    /// The nearest packages behind it that are different.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub through: Vec<String>,
    /// How many more of them there are.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub through_more: usize,
    pub import_files: usize,
    /// The first scripts and configs that name it. Nobody knows what they reach.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub named_in: Vec<String>,
}

/// What a change says about packages.
#[derive(Debug, Default)]
pub(super) struct Updates {
    /// By the changed file that brings the update.
    pub(super) importers: GoneImporters,
    pub(super) packages: Vec<PackageUpdate>,
    /// Whether the change is about nothing else.
    pub(super) is_all: bool,
    /// What it is about, as sentences.
    pub(super) said: Vec<String>,
    /// Why tests may be missing.
    pub(super) open_ends: Vec<String>,
}

/// Stands for a package that somebody asked about, where changed files have
/// their path.
pub(super) fn asked_key(name: &str) -> String {
    format!("package {name}")
}

/// Whether a change is also about packages. Then the answer needs the whole
/// index, because the one of the imports alone lacks manifests and scripts.
pub fn concerns_packages(changed: &[String]) -> bool {
    changed.iter().any(|path| lockfiles::is_lockfile(path) || is_manifest(path))
}

pub(super) fn find(
    db: &Connection,
    project: &AffectedProject,
    question: &AffectedQuestion,
) -> Result<Updates, Problem> {
    let mut found = Updates::default();
    let is_lockfile = |path: &&String| lockfiles::is_lockfile(path);
    let has_lockfile = question.changed.iter().any(|path| is_lockfile(&path));
    let mut counted = 0;
    for path in question.changed {
        let is_lockfile = is_lockfile(&path);
        if !is_lockfile && !is_manifest(path) {
            continue;
        }
        counted += 1;
        let past = Past::of(project, question.since, path);
        let compared = if is_lockfile {
            compare_locks(db, path, &past)
        } else {
            found.open_ends.extend(other_fields(path, &past));
            // The lock file says what is installed for it.
            if has_lockfile {
                continue;
            }
            Ok(compare_manifests(path, &past))
        };
        match compared? {
            Ok(updates) => found.add(db, project.root, path, &updates, &past)?,
            Err(Unreadable(reason)) => found.add_unreadable(path, &reason),
        }
    }
    for name in question.packages {
        found.add_asked(db, project, name)?;
    }
    found.is_all = counted + question.packages.len() > 0 && counted == question.changed.len();
    Ok(found)
}

/// A file now, and in the commit that it is compared with.
struct Past {
    now: Option<String>,
    before: Option<String>,
    /// Such as `HEAD`.
    commit: String,
}

impl Past {
    fn of(project: &AffectedProject, since: Option<&str>, path: &str) -> Self {
        let root = project.root;
        let text = |bytes: Vec<u8>| String::from_utf8_lossy(&bytes).into_owned();
        let at = |commit: &str| git::read_at(root, commit, path).ok().map(text);
        let now = std::fs::read(root.join(path)).ok().map(text);
        // What the branch has changed, not what the other one has since then.
        let base = since.and_then(|name| git::ask(root, &["merge-base", name, "HEAD"]));
        if let Some(base) = base {
            return Self { now, before: at(&base), commit: since.unwrap_or_default().to_owned() };
        }
        let before = at("HEAD");
        if before != now {
            return Self { now, before, commit: "HEAD".to_owned() };
        }
        // It is committed already.
        match git::ask(root, &["log", "-1", "--format=%h", "--", path]).filter(|h| !h.is_empty()) {
            Some(last) => Self { now, before: at(&format!("{last}^")), commit: format!("{last}^") },
            None => Self { now, before: None, commit: "its history".to_owned() },
        }
    }
}

/// The packages that come in another version with another text of the lock file in
/// `path`, or why nobody can tell, as the end of a sentence.
pub fn package_updates_between(
    db: &Connection,
    root: &Path,
    path: &str,
    before: String,
    now: String,
) -> rusqlite::Result<Result<Vec<PackageUpdate>, String>> {
    let past = Past { now: Some(now), before: Some(before), commit: String::new() };
    let updates = match compare_locks(db, path, &past)? {
        Ok(updates) => updates,
        Err(Unreadable(reason)) => return Ok(Err(reason)),
    };
    let mut found = Updates::default();
    found.add_packages(db, root, path, &updates)?;
    Ok(Ok(found.packages))
}

type Compared = rusqlite::Result<Result<Vec<Update>, Unreadable>>;

fn compare_locks(db: &Connection, path: &str, past: &Past) -> Compared {
    let folder = folder_of(path);
    let Past { now, before, commit } = past;
    let manifests = manifests(db, folder)?;
    let read = |text: &Option<String>, missing: &str| match text {
        Some(text) => lockfiles::read(path, text, &manifests),
        None => Err(Unreadable(missing.to_owned())),
    };
    Ok(read(now, "it is gone").and_then(|now| {
        let before = read(before, &format!("Git has no older version of it in {commit}"))?;
        let mut updates = lockfiles::updates(&before, &now);
        for update in &mut updates {
            update.folder = join(folder, &update.folder);
        }
        Ok(updates)
    }))
}

/// What each `package.json` below the lock file asks for, by the folder from
/// there.
fn manifests(db: &Connection, folder: &str) -> rusqlite::Result<Manifests> {
    let mut manifests = Manifests::new();
    let declared: Vec<(String, String, String)> =
        rows(db, "SELECT declared_in, package, version FROM declared_packages", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
    let top = if folder == "." { "" } else { folder };
    for (path, package, range) in declared {
        let place = path.rsplit_once('/').map_or("", |(folder, _)| folder);
        if is_below(top, place) {
            let below = place[top.len()..].trim_start_matches('/').to_owned();
            manifests.entry(below).or_default().insert(package, range);
        }
    }
    Ok(manifests)
}

type Fields = Map<String, Value>;

impl Past {
    fn fields(path: &str, text: Option<&String>) -> Result<Fields, Unreadable> {
        let Some(text) = text else { return Ok(Fields::new()) };
        if name_of(path) != "package.json" {
            let fields = compared_fields(text);
            return fields.ok_or_else(|| Unreadable("it isn't valid JSON".to_owned()));
        }
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|error| Unreadable(format!("it isn't valid JSON ({error})")))
    }
}

/// Without a lock file in the change, other ranges are all that is known.
fn compare_manifests(path: &str, past: &Past) -> Result<Vec<Update>, Unreadable> {
    let ranges = |text| {
        let fields = Past::fields(path, text)?;
        let asked = ASKED.iter().filter_map(|kind| fields.get(*kind)?.as_object());
        let range = |range: &Value| range.as_str().unwrap_or_default().to_owned();
        Ok(asked.flatten().map(|(name, value)| (name.clone(), range(value))).collect::<Ranges>())
    };
    let (before, now): (Ranges, Ranges) =
        (ranges(past.before.as_ref())?, ranges(past.now.as_ref())?);
    let names: IndexSet<&String> = before.keys().chain(now.keys()).collect();
    let changed = names.into_iter().filter(|name| before.get(*name) != now.get(*name));
    let update = |name: &String| Update {
        folder: folder_of(path).to_owned(),
        name: name.clone(),
        before: before.get(name).cloned(),
        after: now.get(name).cloned(),
        through: Vec::new(),
    };
    Ok(changed.map(update).collect())
}

/// What else is different in a manifest, and can have any effect.
fn other_fields(path: &str, past: &Past) -> Option<String> {
    let (before, now) = (
        Past::fields(path, past.before.as_ref()).ok()?,
        Past::fields(path, past.now.as_ref()).ok()?,
    );
    let names: IndexSet<&String> = before.keys().chain(now.keys()).collect();
    let is_followed = |name: &str| ASKED.contains(&name) || WITHOUT_EFFECT.contains(&name);
    let changed: Vec<String> = names
        .into_iter()
        .filter(|name| before.get(*name) != now.get(*name) && !is_followed(name))
        .map(|name| format!("`{name}`"))
        .collect();
    (!changed.is_empty()).then(|| {
        format!(
            "codemap affected: `{path}` has another {} too. Codemap doesn't know what that changes for the tests.",
            changed.join(", ")
        )
    })
}

/// Who asks for a package.
#[derive(Default)]
struct Asking {
    /// The folder of a `package.json`, and which package it names: this one, or
    /// one that needs it.
    packages: IndexSet<(String, String)>,
    /// Why a lock file can't say who needs it.
    unread: Vec<String>,
}

impl Asking {
    fn of(db: &Connection, root: &Path, name: &str) -> rusqlite::Result<Self> {
        let declared: Vec<(String, String, String)> = rows(
            db,
            "SELECT declared_in, package, imported_as FROM declared_packages ORDER BY 1, 2",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        let packages = declared
            .iter()
            .filter(|(_, package, imported_as)| package == name || imported_as == name)
            .map(|(path, package, _)| (folder_of(path).to_owned(), package.clone()))
            .collect();
        let mut asking = Self { packages, unread: Vec::new() };
        let folders = declared.iter().map(|(path, ..)| folder_of(path));
        let folders: IndexSet<&str> = folders.chain(["."]).collect();
        for folder in folders {
            for file in lockfiles::NAMES.into_iter().chain([lockfiles::BINARY]) {
                let path = join(folder, file);
                let Ok(bytes) = std::fs::read(root.join(&path)) else { continue };
                let text = String::from_utf8_lossy(&bytes);
                match lockfiles::read(&path, &text, &manifests(db, folder)?) {
                    Ok(lock) => {
                        let needing = lock.needing(name).into_iter();
                        let needing = needing.map(|(below, one)| (join(folder, below), one.into()));
                        asking.packages.extend(needing);
                    }
                    Err(Unreadable(reason)) => asking.unread.push(format!(
                        "codemap affected: nobody knows which packages need `{name}`, because codemap can't read `{path}`: {reason}."
                    )),
                }
            }
        }
        Ok(asking)
    }
}

/// The folder of a package that is part of the project.
fn own_folder(db: &Connection, name: &str) -> rusqlite::Result<Option<String>> {
    let sql = "SELECT declared_in FROM package_entries WHERE package_name = ? ORDER BY 1 LIMIT 1";
    let found: Vec<String> = rows(db, sql, [name], |row| row.get(0))?;
    Ok(found.first().map(|path| folder_of(path).to_owned()))
}

/// Why somebody can't ask about this package.
fn refusal(db: &Connection, name: &str, unread: &[String]) -> rusqlite::Result<Option<String>> {
    if let Some(folder) = own_folder(db, name)? {
        return Ok(Some(format!(
            "codemap affected: `{name}` is a package of this project. Name the files that changed in `{folder}` instead."
        )));
    }
    let known: Vec<String> =
        rows(db, "SELECT DISTINCT package FROM declared_packages", [], |row| row.get(0))?;
    let known: Vec<&str> = known.iter().map(String::as_str).collect();
    let hint = did_you_mean(name, &known);
    let has_python =
        hint.is_empty() && has_rows(db, "SELECT 1 FROM files WHERE language = 'python'", [])?;
    let others = if has_python { " Codemap doesn't know the packages of Python yet." } else { "" };
    // It may be one that only other packages need.
    let is_open = hint.is_empty() && !unread.is_empty();
    Ok((!is_open).then(|| {
        format!(
            "codemap affected: the project doesn't have a package `{name}`. No `package.json` asks for it, no lock file names it, and no file imports it.{hint}{others}"
        )
    }))
}

impl Updates {
    pub(super) fn names(&self) -> IndexSet<&str> {
        names(&self.packages)
    }

    fn add_asked(
        &mut self,
        db: &Connection,
        project: &AffectedProject,
        name: &str,
    ) -> Result<(), Problem> {
        let Asking { packages: asking, unread } = Asking::of(db, project.root, name)?;
        let imported = imported_name(name);
        let is_imported =
            has_rows(db, "SELECT 1 FROM package_imports WHERE package = ?", [&imported])?;
        if !is_imported
            && (asking.is_empty() || own_folder(db, name)?.is_some())
            && let Some(refusal) = refusal(db, name, &unread)?
        {
            return Err(Problem::Refused(refusal));
        }
        self.open_ends.extend(unread);
        let is_it = |package: &str| package == name || imported_name(package) == name;
        let update = |folder: String, package: String| Update {
            through: if is_it(&package) {
                Vec::new()
            } else {
                vec![Version { name: name.to_owned(), before: None, after: None }]
            },
            folder,
            name: package,
            before: None,
            after: None,
        };
        // One that nobody asks for can still be there, and be imported.
        let is_undeclared = !asking.iter().any(|(_, package)| is_it(package));
        let mut updates: Vec<Update> =
            asking.into_iter().map(|(folder, package)| update(folder, package)).collect();
        if is_imported && is_undeclared {
            updates.push(update(".".to_owned(), name.to_owned()));
        }
        self.add_packages(db, project.root, &asked_key(name), &updates)?;
        let added = &self.packages[self.packages.len() - updates.len()..];
        let needing = || added.iter().filter(|update| !update.through.is_empty());
        if needing().next().is_some() {
            let more =
                if added.iter().any(|update| update.through.is_empty()) { "also " } else { "" };
            self.said.push(format!("`{name}` {more}comes with {}.", name_some(needing(), quoted)));
        }
        Ok(())
    }

    fn add_unreadable(&mut self, path: &str, reason: &str) {
        self.said.push(format!("Codemap can't tell which packages `{path}` changes: {reason}."));
        self.open_ends.push(format!(
            "codemap affected: nobody knows which packages `{path}` changes, so run all tests."
        ));
    }

    fn add(
        &mut self,
        db: &Connection,
        root: &Path,
        path: &str,
        updates: &[Update],
        past: &Past,
    ) -> rusqlite::Result<()> {
        if updates.is_empty() {
            self.said.push(format!("`{path}` brings the same packages as in {}.", past.commit));
            return Ok(());
        }
        self.add_packages(db, root, path, updates)?;
        let added = &self.packages[self.packages.len() - updates.len()..];
        self.said.push(format!(
            "`{path}` changes {} compared with {}: {}.",
            count(names(added).len(), "package"),
            past.commit,
            name_some(added.iter(), ToString::to_string)
        ));
        Ok(())
    }

    /// `from` stands for all that import one of them.
    fn add_packages(
        &mut self,
        db: &Connection,
        root: &Path,
        from: &str,
        updates: &[Update],
    ) -> rusqlite::Result<()> {
        let Named { loaded_in, elsewhere } = named::find(
            db,
            root,
            &updates.iter().map(|update| imported_name(&update.name)).collect(),
        )?;
        let importers = Importers::of(db, updates, loaded_in)?;
        let mut mentions = mentions(db, updates.iter().map(|update| &*update.name))?;
        let mut files = IndexSet::new();
        let mut added = Vec::new();
        for update in updates {
            let importing = importers.of_update(update);
            files.extend(importing.iter().map(|file| (*file).to_owned()));
            let places = mentions.entry(update.name.clone()).or_default();
            if let Some(more) = elsewhere.get(&imported_name(&update.name)) {
                add_places(places, more, |file| importing.contains(&file));
            }
            added.push(PackageUpdate {
                package: update.name.clone(),
                folder: update.folder.clone(),
                before: update.before.clone(),
                after: update.after.clone(),
                through: update.through.iter().take(NAMED).map(described).collect(),
                through_more: update.through.len().saturating_sub(NAMED),
                import_files: importing.len(),
                named_in: places.clone(),
            });
        }
        self.importers.insert(from.to_owned(), files);
        self.open_ends.extend(tools(&added));
        self.open_ends.extend(unused(&added));
        self.packages.extend(added);
        Ok(())
    }
}

/// `lodash` 4.17.20 → 4.17.21, or through what else it changes.
impl std::fmt::Display for PackageUpdate {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        let Self { package, before, after, through, through_more, .. } = self;
        write!(formatter, "`{package}`")?;
        match (before, after) {
            (Some(before), Some(after)) if before != after => {
                write!(formatter, " {before} → {after}")
            }
            (Some(before), None) => write!(formatter, " {before} is gone"),
            (None, Some(after)) => write!(formatter, " {after} is new"),
            _ => match &through[..] {
                [] => Ok(()),
                [first, others @ ..] => {
                    write!(formatter, " through {first}")?;
                    match others.len() + through_more {
                        0 => Ok(()),
                        more => write!(formatter, " and {more} more"),
                    }
                }
            },
        }
    }
}

fn described(version: &Version) -> String {
    let Version { name, before, after } = version;
    match (before, after) {
        (Some(before), Some(after)) => format!("{name} {before} → {after}"),
        (Some(before), None) => format!("{name} {before}, which is gone"),
        (None, Some(after)) => format!("{name} {after}, which is new"),
        (None, None) => name.clone(),
    }
}

/// Those that say the most come first: the package itself has another version.
/// Several folders can ask for one package.
fn name_some<'a>(
    updates: impl Iterator<Item = &'a PackageUpdate>,
    name: impl Fn(&PackageUpdate) -> String,
) -> String {
    let mut sorted: Vec<&PackageUpdate> = updates.collect();
    sorted.sort_by_key(|update| (update.before == update.after, update.import_files == 0));
    let names: IndexSet<String> = sorted.into_iter().map(name).collect();
    let more = names.len().saturating_sub(NAMED);
    let more = if more > 0 { format!(" and {more} more") } else { String::new() };
    format!("{}{more}", names.into_iter().take(NAMED).collect::<Vec<_>>().join(", "))
}

fn quoted(update: &PackageUpdate) -> String {
    format!("`{}`", update.package)
}

fn names(updates: &[PackageUpdate]) -> IndexSet<&str> {
    updates.iter().map(|update| &*update.package).collect()
}

fn tools(updates: &[PackageUpdate]) -> Option<String> {
    let named = || updates.iter().filter(|update| !update.named_in.is_empty());
    let first = named().next()?.named_in.first()?;
    let is_one = named().map(|update| &update.package).collect::<IndexSet<_>>().len() == 1;
    let (are, tool) = if is_one { ("is", "it is one") } else { ("are", "one of them is one") };
    Some(format!(
        "codemap affected: {} {are} also named without an import, for example in {first}. Codemap doesn't know which tests a tool or a plugin reaches, so run all tests if {tool}.",
        name_some(named(), quoted)
    ))
}

fn unused(updates: &[PackageUpdate]) -> Option<String> {
    let used = updates.iter().filter(|one| one.import_files > 0 || !one.named_in.is_empty());
    let used: IndexSet<&str> = used.map(|update| &*update.package).collect();
    let unused = || updates.iter().filter(|update| !used.contains(&*update.package));
    let amount = names(updates).len() - used.len();
    (amount > 0).then(|| {
        format!(
            "codemap affected: nothing in the project imports or names {}. Types and plugins can be used without that, so nobody knows whether a test needs {}.",
            name_some(unused(), quoted),
            by_count(amount, "it", "them")
        )
    })
}

/// Who imports the updated packages, and whose `package.json` speaks for them.
struct Importers {
    /// By the name in an import.
    files: FxHashMap<String, Vec<String>>,
    /// The folders whose `package.json` asks for it, the deepest first.
    asking: FxHashMap<String, Vec<String>>,
}

impl Importers {
    fn of(
        db: &Connection,
        updates: &[Update],
        loaded_in: FxHashMap<String, Vec<String>>,
    ) -> rusqlite::Result<Self> {
        let names: IndexSet<String> =
            updates.iter().map(|update| imported_name(&update.name)).collect();
        let names = json(&names);
        let grouped = |sql: &str| -> rusqlite::Result<FxHashMap<String, Vec<String>>> {
            let mut groups: FxHashMap<String, Vec<String>> = FxHashMap::default();
            for (name, value) in rows(db, sql, [&names], |row| Ok((row.get(0)?, row.get(1)?)))? {
                groups.entry(name).or_default().push(value);
            }
            Ok(groups)
        };
        let mut files = grouped(
            "SELECT DISTINCT package, file_path FROM package_imports
             WHERE package IN (SELECT value FROM json_each(?)) ORDER BY 1, 2",
        )?;
        #[expect(clippy::iter_over_hash_type, reason = "each is sorted by itself")]
        for (name, more) in loaded_in {
            let files = files.entry(name).or_default();
            files.extend(more);
            files.sort_unstable();
            files.dedup();
        }
        let mut asking = grouped(
            "SELECT DISTINCT imported_as, declared_in FROM declared_packages
             WHERE imported_as IN (SELECT value FROM json_each(?))",
        )?;
        #[expect(clippy::iter_over_hash_type, reason = "each is sorted by itself")]
        for manifests in asking.values_mut() {
            for manifest in &mut *manifests {
                *manifest = folder_of(manifest).to_owned();
            }
            manifests.sort_by_key(|folder| std::cmp::Reverse(depth(folder)));
        }
        Ok(Self { files, asking })
    }

    /// The nearest `package.json` above a file that asks for a package decides
    /// which one the file gets. Without one, it can be any.
    fn of_update(&self, update: &Update) -> Vec<&str> {
        let name = imported_name(&update.name);
        let asking = self.asking.get(&name).map_or(&[][..], Vec::as_slice);
        let takes_it = |file: &&String| {
            let nearest = asking.iter().find(|folder| *folder == "." || is_below(folder, file));
            nearest.is_none_or(|folder| *folder == update.folder)
        };
        let files = self.files.get(&name).into_iter().flatten();
        files.filter(takes_it).map(String::as_str).collect()
    }
}

fn depth(folder: &str) -> usize {
    if folder == "." { 0 } else { folder.split('/').count() }
}

/// Adds the first place of each file that isn't known yet.
fn add_places(places: &mut Vec<String>, more: &[String], imports: impl Fn(&str) -> bool) {
    for place in more {
        let file = place.rsplit_once(':').map_or(&**place, |(file, _)| file);
        let is_known = |known: &String| known.starts_with(&format!("{file}:"));
        if places.len() < NAMED && !imports(file) && !places.iter().any(is_known) {
            places.push(place.clone());
        }
    }
}

/// Who uses a package without an import.
#[derive(Debug, Default)]
pub(crate) struct OtherUsers {
    /// Files that hand its name to something that loads it.
    pub(crate) loaded_in: Vec<String>,
    /// The first scripts, configs and other places that name it.
    pub(crate) named_in: Vec<String>,
    /// Packages that need it, if no `package.json` asks for it itself.
    pub(crate) needed_by: Vec<String>,
}

/// `imported_as` are the names that an import has for it.
pub(crate) fn find_other_users(
    db: &Connection,
    root: &Path,
    name: &str,
    imported_as: &IndexSet<String>,
) -> rusqlite::Result<OtherUsers> {
    let Named { loaded_in, elsewhere } =
        named::find(db, root, &imported_as.iter().cloned().collect())?;
    let importing: IndexSet<String> = rows(
        db,
        "SELECT DISTINCT file_path FROM package_imports
         WHERE package IN (SELECT value FROM json_each(?))",
        [json(imported_as)],
        |row| row.get(0),
    )?
    .into_iter()
    .collect();
    let mut named_in = mentions(db, [name].into_iter())?.remove(name).unwrap_or_default();
    let more: Vec<String> =
        imported_as.iter().filter_map(|name| elsewhere.get(name)).flatten().cloned().collect();
    add_places(&mut named_in, &more, |file| importing.contains(file));
    let asking = Asking::of(db, root, name)?.packages;
    let mut needed_by: IndexSet<String> = asking.into_iter().map(|(_, package)| package).collect();
    if needed_by.contains(name) {
        needed_by.clear();
    }
    Ok(OtherUsers {
        loaded_in: imported_as
            .iter()
            .filter_map(|name| loaded_in.get(name))
            .flatten()
            .cloned()
            .collect(),
        named_in,
        needed_by: needed_by.into_iter().collect(),
    })
}

/// Where scripts and configs certainly name these packages, without an import.
fn mentions<'a>(
    db: &Connection,
    names: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<FxHashMap<String, Vec<String>>> {
    let names: IndexSet<&str> = names.collect();
    let found: Vec<(String, String, Option<u32>)> = rows(
        db,
        "SELECT package, file_path, line_number FROM package_mentions m
         WHERE is_possible = 0 AND package IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (
             SELECT 1 FROM package_imports i
             WHERE i.file_path = m.file_path AND i.package = m.package)
         ORDER BY file_path",
        [json(&names)],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let mut mentions: FxHashMap<String, Vec<String>> = FxHashMap::default();
    for (package, path, line) in found {
        let line = line.map_or_else(String::new, |line| format!(":{line}"));
        let places = mentions.entry(package).or_default();
        if places.len() < NAMED {
            places.push(format!("{path}{line}"));
        }
    }
    Ok(mentions)
}
