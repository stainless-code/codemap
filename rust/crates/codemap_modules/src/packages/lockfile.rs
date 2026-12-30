//! Which peers a package needs, when it isn't installed.

use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use regress::Regex;
use rustc_hash::FxHashSet;
use serde_json::Value;

use super::facts::required_peers;
use super::read_text;
use crate::json::{self, Object, without_comments_and_trailing_commas};
use crate::memo::Memo;
use crate::pattern::pattern;

type Peers = IndexMap<String, IndexSet<String>>;
type Reader = fn(&str) -> Peers;

/// Their names, in the same order.
pub(crate) const LOCKFILES: [&str; 5] =
    [READERS[0].0, READERS[1].0, READERS[2].0, READERS[3].0, READERS[4].0];

/// The first one in a folder counts.
const READERS: [(&str, Reader); 5] = [
    ("pnpm-lock.yaml", read_pnpm_lock),
    ("package-lock.json", read_npm_lock),
    ("npm-shrinkwrap.json", read_npm_lock),
    ("bun.lock", read_bun_lock),
    ("yarn.lock", read_yaml_entries),
];

static MERGE_CONFLICT: LazyLock<Regex> = LazyLock::new(|| pattern("^<{7} ", "m"));
static YARN_WITHOUT_PEERS: LazyLock<Regex> = LazyLock::new(|| pattern("^# yarn lockfile v1$", "m"));
/// Newer versions of pnpm can put a document about pnpm itself before the project's.
static PNPM_PACKAGES: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^packages:\n((?: .*\n|\n)*)", "m"));
static ENTRY: LazyLock<Regex> = LazyLock::new(|| {
    pattern(r#"^["']?\/?(@?[^@\s"']+)@.*:(?: \{\})?\n((?: .*(?:\n|$)|\n(?= ))*)"#, "m")
});
static PEERS: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^  peerDependencies:\n((?: {4}.*(?:\n|$))*)", "m"));
static PEER_SETTINGS: LazyLock<Regex> =
    LazyLock::new(|| pattern(r"^  peerDependenciesMeta:\n((?: {4}.*(?:\n|$))*)", "m"));
static KEY: LazyLock<Regex> = LazyLock::new(|| pattern(r#"^ {4}["']?([^"':\s]+)["']?:"#, "m"));
static OPTIONAL_KEY: LazyLock<Regex> =
    LazyLock::new(|| pattern(r#"^ {4}["']?([^"':\s]+)["']?:\n {6}optional: ["']?true"#, "m"));

#[derive(Default)]
pub(super) struct Lockfiles {
    peers: Memo<PathBuf, Option<Rc<Peers>>>,
}

impl Lockfiles {
    /// `None` if no lockfile above `folder` knows the package.
    pub(super) fn peers_of(&self, folder: &Path, name: &str) -> Option<Vec<String>> {
        Some(self.nearest_to(folder)?.get(name)?.iter().cloned().collect())
    }

    fn nearest_to(&self, folder: &Path) -> Option<Rc<Peers>> {
        self.peers.get(folder, || match read_lockfile_in(folder) {
            Some(peers) => Some(Rc::new(peers)),
            None => self.nearest_to(folder.parent()?),
        })
    }
}

fn read_lockfile_in(folder: &Path) -> Option<Peers> {
    READERS.iter().find_map(|(name, read)| {
        let text = read_text(&folder.join(name))?;
        if MERGE_CONFLICT.find(&text).is_some() {
            return Some(Peers::new());
        }
        Some(read(&text.replace("\r\n", "\n")))
    })
}

fn read_pnpm_lock(text: &str) -> Peers {
    let sections = PNPM_PACKAGES.find_iter(text).filter_map(|found| found.group(1));
    let packages: Vec<&str> = sections.map(|section| &text[section]).collect();
    let packages = packages.join("\n");
    let lines = packages.split('\n').map(|line| line.strip_prefix("  ").unwrap_or(line));
    read_yaml_entries(&lines.collect::<Vec<_>>().join("\n"))
}

/// Both `pnpm-lock.yaml` and `yarn.lock` have `name@version:` and what belongs to it.
fn read_yaml_entries(text: &str) -> Peers {
    let mut found = Peers::new();
    if YARN_WITHOUT_PEERS.find(text).is_some() {
        return found;
    }
    for entry in ENTRY.find_iter(text) {
        let part = |group| entry.group(group).map_or("", |part| &text[part]);
        let (name, fields) = (part(1), part(2));
        let optional = keys_in(fields, &PEER_SETTINGS, &OPTIONAL_KEY);
        let peers = keys_in(fields, &PEERS, &KEY);
        let required = peers.difference(&optional).copied().map(str::to_owned);
        found.entry(name.to_owned()).or_default().extend(required);
    }
    found
}

fn keys_in<'a>(entry: &'a str, field: &Regex, key: &Regex) -> FxHashSet<&'a str> {
    let block = field.find(entry).and_then(|found| found.group(1));
    let block = block.map_or("", |block| &entry[block]);
    key.find_iter(block).filter_map(|found| found.group(1)).map(|name| &block[name]).collect()
}

fn read_npm_lock(text: &str) -> Peers {
    let mut found = Peers::new();
    for (path, entry) in &packages_in(text) {
        let Some(name) = installed_name(path) else {
            continue;
        };
        if let Value::Object(entry) = entry
            && entry.get("link") != Some(&Value::Bool(true))
        {
            found.entry(name.to_owned()).or_default().extend(required_peers(entry));
        }
    }
    found
}

/// `@scope/name` of `a/node_modules/@scope/name`.
fn installed_name(path: &str) -> Option<&str> {
    let (before, name) = path.rsplit_once("node_modules/")?;
    let parts: Vec<&str> = name.split('/').collect();
    let is_name = match parts[..] {
        [name] => !name.is_empty(),
        [scope, name] => scope.len() > 1 && scope.starts_with('@') && !name.is_empty(),
        _ => false,
    };
    (is_name && (before.is_empty() || before.ends_with('/'))).then_some(name)
}

fn read_bun_lock(text: &str) -> Peers {
    let mut found = Peers::new();
    for entry in packages_in(&without_comments_and_trailing_commas(text)).values() {
        let Some([Value::String(id), details @ ..]) = entry.as_array().map(Vec::as_slice) else {
            continue;
        };
        if let Some(manifest) = details.iter().find_map(Value::as_object) {
            let version = id.char_indices().skip(1).find(|(_, c)| *c == '@');
            let name = version.map_or(id.as_str(), |(at, _)| &id[..at]);
            found.entry(name.to_owned()).or_default().extend(required_peers(manifest));
        }
    }
    found
}

fn packages_in(text: &str) -> Object {
    match json::parse_object(text).and_then(|mut lock| lock.remove("packages")) {
        Some(Value::Object(packages)) => packages,
        _ => Object::new(),
    }
}
