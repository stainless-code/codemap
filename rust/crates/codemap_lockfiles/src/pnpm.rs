use crate::lines::{self, Node};
use crate::{Builder, Id, Lock, Package, Unreadable, parse_json, split_name};

const ASKED: [&str; 3] = ["dependencies", "devDependencies", "optionalDependencies"];
const NEEDED: [&str; 3] = ["dependencies", "optionalDependencies", PEERS];
/// Only since version 13 with the package that each leads to.
const PEERS: &str = "peerDependencies";

pub(crate) fn read(text: &str) -> Result<Lock, Unreadable> {
    // Newer versions can put a document about pnpm itself before that of the
    // project.
    let text = text.strip_prefix("---\n").unwrap_or(text);
    let text = text.rsplit("\n---\n").next().unwrap_or(text);
    // Since version 13, the project's is JSON.
    let file = if text.trim_ascii_start().starts_with('{') {
        Node::from(&parse_json(text)?)
    } else {
        lines::read(text, true)
    };
    let version = file.text("lockfileVersion");
    let is_known = version.split('.').next().and_then(|major| major.parse().ok());
    if !is_known.is_some_and(|major: u32| matches!(major, 5..=9 | 13)) {
        return Err(Unreadable(format!(
            "its `lockfileVersion` {version:?} isn't one that codemap knows"
        )));
    }
    let nothing = Node::default();
    let packages = file.get("packages").unwrap_or(&nothing);
    // Since version 9, what a package needs stands beside what it is.
    let entries = file.get("snapshots").unwrap_or(packages);
    let patches = file.get("settings").and_then(|settings| settings.get("patchedDependencies"));
    let mut lock = Builder::default();
    let mut needs = Vec::new();
    for entry in &entries.inside {
        let key = entry.key.trim_start_matches('/');
        let (name, version) = name_and_version(key);
        // Peers are packages of their own, but a patch only stands here.
        let patch = key.split('(').find(|part| part.starts_with("patch_hash="));
        let patch = patch.or_else(|| Some(&*patches?.get(key)?.value));
        let source = patch.unwrap_or_default().to_owned();
        lock.add(key, Package { name, version, source, needs: Vec::new() });
        let mut needed = entry.ranges(&NEEDED);
        // One for each choice of peers.
        for choice in entry.get("snapshots").into_iter().flat_map(|all| &all.inside) {
            needed.extend(choice.ranges(&NEEDED));
        }
        needs.push((key.to_owned(), needed));
    }
    lock.link(needs, |lock, _, name, version| find(lock, name, version));
    match file.get("importers").or_else(|| file.get("projects")) {
        Some(folders) => {
            for folder in &folders.inside {
                let path = if folder.key == "." { "" } else { &folder.key };
                lock.add_folder(path, &folder.ranges(&ASKED), find);
            }
        }
        None => lock.add_folder("", &file.ranges(&ASKED), find),
    }
    Ok(lock.lock)
}

/// `version` can be the whole key of a package with another name.
fn find(lock: &Builder, name: &str, version: &str) -> Vec<Id> {
    let version = version.trim_start_matches('/');
    let keys = [format!("{name}@{version}"), format!("{name}/{version}"), version.to_owned()];
    keys.iter().find_map(|key| lock.id(key)).into_iter().collect()
}

/// Of `a@1.2.3(b@4.5.6)`, and before version 6 of `a/1.2.3_b@4.5.6`.
fn name_and_version(key: &str) -> (String, String) {
    let key = key.split('(').next().unwrap_or(key);
    let old = key.split('_').next().unwrap_or(key).rsplit_once('/');
    let is_old = |version: &&str| version.starts_with(|c: char| c.is_ascii_digit());
    let (name, version) = match old.filter(|(_, version)| is_old(version) && !version.contains('@'))
    {
        Some(found) => found,
        None => split_name(key).unwrap_or((key, "")),
    };
    (name.to_owned(), version.to_owned())
}
