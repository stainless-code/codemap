//! What another lock file installs: which of the packages that a project names
//! are different now, by themselves or through one that they need.

mod bun;
mod diff;
mod lines;
mod npm;
mod pnpm;
mod yarn;

use indexmap::IndexMap;
use rustc_hash::FxHashMap;
use serde_json::Value;

pub use diff::{Update, Version, updates};

/// The packages that a `package.json` asks for, with their ranges.
pub type Ranges = IndexMap<String, String>;

/// By the folder of each `package.json`, `""` for the one beside the lock file.
/// Only Yarn 1 needs them, because its lock file doesn't say who asks for what.
pub type Manifests = IndexMap<String, Ranges>;

/// The files that this crate can read.
pub const NAMES: [&str; 5] =
    ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"];

/// Bun writes it no more, and only Bun can read it.
pub const BINARY: &str = "bun.lockb";

/// Those of other languages. An update of them reaches tests too.
const OTHERS: [&str; 11] = [
    "Cargo.lock",
    "Gemfile.lock",
    "Pipfile.lock",
    "composer.lock",
    "deno.lock",
    "go.sum",
    "gradle.lockfile",
    "mix.lock",
    "pdm.lock",
    "poetry.lock",
    "uv.lock",
];

pub fn is_lockfile(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    NAMES.contains(&name) || name == BINARY || OTHERS.contains(&name)
}

/// Whether this crate knows the kind of lock file, even if only Bun can read it.
pub fn is_readable(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    NAMES.contains(&name) || name == BINARY
}

/// Which package a name leads to, in each place that asks for one.
#[derive(Debug, Default)]
pub struct Lock {
    /// By folder: what its `package.json` asks for.
    folders: IndexMap<String, IndexMap<String, Id>>,
    packages: Vec<Package>,
}

/// A place in [`Lock::packages`].
type Id = usize;

#[derive(Debug, Default)]
struct Package {
    name: String,
    version: String,
    /// Empty for one from a registry, where a version never changes. Otherwise
    /// its patch, or where it comes from.
    source: String,
    /// Those that come with it.
    needs: Vec<Id>,
}

/// Why a file can't be read, as the end of a sentence.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Unreadable(pub String);

/// `path` says which kind of file it is.
pub fn read(path: &str, text: &str, manifests: &Manifests) -> Result<Lock, Unreadable> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text).replace("\r\n", "\n");
    if text.starts_with("<<<<<<< ") || text.contains("\n<<<<<<< ") {
        return Err(Unreadable("it has conflicts of a merge".to_owned()));
    }
    match path.rsplit('/').next().unwrap_or(path) {
        "package-lock.json" | "npm-shrinkwrap.json" => npm::read(&text),
        "pnpm-lock.yaml" => pnpm::read(&text),
        "yarn.lock" => yarn::read(&text, manifests),
        "bun.lock" => bun::read(&text),
        BINARY => Err(Unreadable(
            "it is in a format that only Bun reads. `bun install --save-text-lockfile` writes `bun.lock`".to_owned(),
        )),
        _ => Err(Unreadable("codemap doesn't read this kind of lock file yet".to_owned())),
    }
}

/// Packages by their key in the file, while the file is read.
#[derive(Default)]
struct Builder {
    lock: Lock,
    ids: FxHashMap<String, Id>,
}

impl Builder {
    fn add(&mut self, key: &str, package: Package) {
        self.ids.insert(key.to_owned(), self.lock.packages.len());
        self.lock.packages.push(package);
    }

    fn id(&self, key: &str) -> Option<Id> {
        self.ids.get(key).copied()
    }

    /// Links what each package needs. `find` gets the key of the package and
    /// what the file says about a need.
    fn link(
        &mut self,
        needs: Vec<(String, Ranges)>,
        find: impl Fn(&Self, &str, &str, &str) -> Vec<Id>,
    ) {
        for (key, needs) in needs {
            let found = needs.iter().flat_map(|(name, range)| find(self, &key, name, range));
            let found = found.collect();
            if let Some(id) = self.id(&key) {
                self.lock.packages[id].needs = found;
            }
        }
    }

    fn add_folder(
        &mut self,
        folder: &str,
        asked: &Ranges,
        find: impl Fn(&Self, &str, &str) -> Vec<Id>,
    ) {
        let found = asked.iter().filter_map(|(name, range)| {
            Some((name.clone(), find(self, name, range).first().copied()?))
        });
        let found = found.collect();
        self.lock.folders.insert(folder.to_owned(), found);
    }
}

/// Where a package comes from, if that isn't a registry.
fn source(resolved: &str) -> &str {
    if resolved.starts_with("http") && resolved.contains("/-/") { "" } else { resolved }
}

/// `name` and the rest of `@scope/name@1.2.3`.
fn split_name(id: &str) -> Option<(&str, &str)> {
    let at = id.char_indices().skip(1).find(|(_, c)| *c == '@')?.0;
    Some((&id[..at], &id[at + 1..]))
}

/// Bun and pnpm put a comma behind the last entry too.
fn parse_json(text: &str) -> Result<Value, Unreadable> {
    serde_json::from_str(&without_last_commas(text))
        .map_err(|error| Unreadable(format!("it isn't valid JSON ({error})")))
}

fn without_last_commas(text: &str) -> String {
    let mut kept = String::with_capacity(text.len());
    let (mut is_in_text, mut is_escaped) = (false, false);
    for (at, c) in text.char_indices() {
        if is_in_text {
            is_in_text = is_escaped || c != '"';
            is_escaped = !is_escaped && c == '\\';
        } else if c == '"' {
            is_in_text = true;
        } else if c == ',' && text[at + 1..].trim_ascii_start().starts_with(['}', ']']) {
            continue;
        }
        kept.push(c);
    }
    kept
}
