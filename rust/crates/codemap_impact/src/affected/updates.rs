//! Updates of packages. No file imports a lock file, but whoever imports a
//! package that it brings in another version depends on it.

use codemap_lockfiles::{self as lockfiles, Manifests, Ranges, Unreadable, Update, Version};
use codemap_modules::imported_name;
use codemap_modules::paths::{folder_of, join, name_of};
use codemap_project::git;
use codemap_project::paths::is_below;
use indexmap::IndexSet;
use rusqlite::Connection;
use rustc_hash::FxHashMap;
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::{Map, Value};

use super::{AffectedProject, AffectedQuestion, GoneImporters};
use crate::sql::{json, rows};
use crate::words::{by_count, count};

const MANIFEST: &str = "package.json";
/// How many are named in a sentence.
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

/// A package that is there in another version now.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct PackageUpdate {
    /// As the `package.json` calls it.
    pub package: String,
    /// The folder of that `package.json`, `.` for the project itself.
    pub folder: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<String>,
    /// The packages behind it that are different, the nearest first.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub through: Vec<String>,
    pub import_files: usize,
    /// Scripts and configs that name it. Nobody knows what they reach.
    #[serde(skip_serializing_if = "Vec::is_empty")]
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

/// Whether a change is also about packages. Then the answer needs the whole
/// index, because the one of the imports alone lacks manifests and scripts.
pub fn concerns_packages(changed: &[String]) -> bool {
    changed.iter().any(|path| lockfiles::is_lockfile(path) || name_of(path) == MANIFEST)
}

pub(super) fn find(
    db: &Connection,
    project: &AffectedProject,
    question: &AffectedQuestion,
) -> rusqlite::Result<Updates> {
    let mut found = Updates::default();
    let is_lockfile = |path: &&String| lockfiles::is_lockfile(path);
    let has_lockfile = question.changed.iter().any(|path| is_lockfile(&path));
    let mut counted = 0;
    for path in question.changed {
        let is_lockfile = is_lockfile(&path);
        if !is_lockfile && name_of(path) != MANIFEST {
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
            Ok(updates) => found.add(db, path, &updates, &past)?,
            Err(Unreadable(reason)) => found.add_unreadable(path, &reason),
        }
    }
    found.is_all = counted > 0 && counted == question.changed.len();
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
        let last = git::ask(root, &["log", "-1", "--format=%h", "--", path]).unwrap_or_default();
        let commit = format!("{last}^");
        Self { now, before: at(&commit), commit }
    }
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
        let place = path.strip_suffix(MANIFEST).unwrap_or(&path).trim_end_matches('/');
        if is_below(top, place) {
            let below = place[top.len()..].trim_start_matches('/').to_owned();
            manifests.entry(below).or_default().insert(package, range);
        }
    }
    Ok(manifests)
}

type Fields = Map<String, Value>;

impl Past {
    fn fields(text: Option<&String>) -> Result<Fields, Unreadable> {
        let Some(text) = text else { return Ok(Fields::new()) };
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
            .map_err(|error| Unreadable(format!("it isn't valid JSON ({error})")))
    }
}

/// Without a lock file in the change, other ranges are all that is known.
fn compare_manifests(path: &str, past: &Past) -> Result<Vec<Update>, Unreadable> {
    let ranges = |text| {
        let fields = Past::fields(text)?;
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

/// What else is different in a `package.json`, and can have any effect.
fn other_fields(path: &str, past: &Past) -> Option<String> {
    let (before, now) =
        (Past::fields(past.before.as_ref()).ok()?, Past::fields(past.now.as_ref()).ok()?);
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

impl Updates {
    fn add_unreadable(&mut self, path: &str, reason: &str) {
        self.said.push(format!("Codemap can't tell which packages `{path}` changes: {reason}."));
        self.open_ends.push(format!(
            "codemap affected: nobody knows which packages `{path}` changes, so run all tests."
        ));
    }

    fn add(
        &mut self,
        db: &Connection,
        path: &str,
        updates: &[Update],
        past: &Past,
    ) -> rusqlite::Result<()> {
        if updates.is_empty() {
            self.said.push(format!("`{path}` brings the same packages as in {}.", past.commit));
            return Ok(());
        }
        let importers = Importers::of(db, updates)?;
        let mentions = mentions(db, updates)?;
        let mut files = IndexSet::new();
        let mut added = Vec::new();
        for update in updates {
            let importing = importers.of_update(update);
            files.extend(importing.iter().map(|file| (*file).to_owned()));
            added.push(PackageUpdate {
                package: update.name.clone(),
                folder: update.folder.clone(),
                before: update.before.clone(),
                after: update.after.clone(),
                through: update.through.iter().map(described).collect(),
                import_files: importing.len(),
                named_in: mentions.get(&*update.name).cloned().unwrap_or_default(),
            });
        }
        self.importers.insert(path.to_owned(), files);
        self.said.push(format!(
            "`{path}` brings {} in another version than {}: {}.",
            count(added.len(), "package"),
            past.commit,
            name_some(&added, ToString::to_string)
        ));
        self.open_ends.extend(tools(&added));
        self.open_ends.extend(unused(&added));
        self.packages.extend(added);
        Ok(())
    }
}

/// `lodash` 4.17.20 → 4.17.21, or through what else it changes.
impl std::fmt::Display for PackageUpdate {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        let Self { package, before, after, through, .. } = self;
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
                    if others.is_empty() {
                        Ok(())
                    } else {
                        write!(formatter, " and {} more", others.len())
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
fn name_some(updates: &[PackageUpdate], name: impl Fn(&PackageUpdate) -> String) -> String {
    let mut sorted: Vec<&PackageUpdate> = updates.iter().collect();
    sorted.sort_by_key(|update| (update.before == update.after, update.import_files == 0));
    let mut names: Vec<String> = sorted.iter().map(|update| name(update)).collect();
    names.dedup();
    let more = names.len().saturating_sub(NAMED);
    names.truncate(NAMED);
    let more = if more > 0 { format!(" and {more} more") } else { String::new() };
    format!("{}{more}", names.join(", "))
}

fn tools(updates: &[PackageUpdate]) -> Option<String> {
    let named: Vec<PackageUpdate> =
        updates.iter().filter(|update| !update.named_in.is_empty()).cloned().collect();
    let first = named.first()?.named_in.first()?;
    Some(format!(
        "codemap affected: scripts and configs name {}, for example {first}. Codemap doesn't know which tests a tool or a plugin reaches, so run all tests if {} one.",
        name_some(&named, |update| format!("`{}`", update.package)),
        by_count(named.len(), "it is", "one of them is")
    ))
}

fn unused(updates: &[PackageUpdate]) -> Option<String> {
    let is_unused =
        |update: &&PackageUpdate| update.import_files == 0 && update.named_in.is_empty();
    let unused: Vec<PackageUpdate> = updates.iter().filter(is_unused).cloned().collect();
    (!unused.is_empty()).then(|| {
        format!(
            "codemap affected: nothing in the project imports or names {}. Types and plugins can be used without that, so nobody knows whether a test needs {}.",
            name_some(&unused, |update| format!("`{}`", update.package)),
            by_count(unused.len(), "it", "them")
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
    fn of(db: &Connection, updates: &[Update]) -> rusqlite::Result<Self> {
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
        let files = grouped(
            "SELECT DISTINCT package, file_path FROM package_imports
             WHERE package IN (SELECT value FROM json_each(?)) ORDER BY 1, 2",
        )?;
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

/// Where scripts and configs certainly name these packages.
fn mentions(
    db: &Connection,
    updates: &[Update],
) -> rusqlite::Result<FxHashMap<String, Vec<String>>> {
    let names: IndexSet<&String> = updates.iter().map(|update| &update.name).collect();
    let found: Vec<(String, String, Option<u32>)> = rows(
        db,
        "SELECT package, file_path, line_number FROM package_mentions
         WHERE is_possible = 0 AND package IN (SELECT value FROM json_each(?))
         ORDER BY file_path",
        [json(&names)],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let mut mentions: FxHashMap<String, Vec<String>> = FxHashMap::default();
    for (package, path, line) in found {
        let line = line.map_or_else(String::new, |line| format!(":{line}"));
        mentions.entry(package).or_default().push(format!("{path}{line}"));
    }
    Ok(mentions)
}
