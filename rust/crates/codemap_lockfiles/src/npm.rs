use serde_json::{Map, Value};

use crate::{Builder, Id, Lock, Package, Ranges, Unreadable, parse_json, source};

const MODULES: &str = "node_modules/";
const ASKED: [&str; 4] =
    ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
/// `debug` only names `supports-color` in the last one, and loads it if it is there.
const NEEDED: [&str; 4] =
    ["dependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta"];

pub(crate) fn read(text: &str) -> Result<Lock, Unreadable> {
    let file = parse_json(text)?;
    let Some(packages) = file.get("packages").and_then(Value::as_object) else {
        return Err(Unreadable(
            "npm 6 or older wrote it. `npm install` with a newer npm writes it anew".to_owned(),
        ));
    };
    let mut lock = Builder::default();
    let (mut needs, mut folders) = (Vec::new(), Vec::new());
    for (path, entry) in packages {
        let Some(entry) = entry.as_object() else {
            continue;
        };
        // A link leads to a package of the project itself.
        if entry.get("link") == Some(&Value::Bool(true)) {
            continue;
        }
        let Some((_, installed_as)) = path.rsplit_once(MODULES) else {
            folders.push((path, ranges(entry, &ASKED)));
            continue;
        };
        let text = |key: &str| entry.get(key).and_then(Value::as_str).unwrap_or_default();
        let name = if text("name").is_empty() { installed_as } else { text("name") };
        lock.add(
            path,
            Package {
                name: name.to_owned(),
                version: text("version").to_owned(),
                source: source(text("resolved")).to_owned(),
                needs: Vec::new(),
            },
        );
        needs.push((path.clone(), ranges(entry, &NEEDED)));
    }
    lock.link(needs, |lock, path, name, _| find(lock, path, name));
    for (folder, asked) in folders {
        lock.add_folder(folder, &asked, |lock, name, _| find(lock, folder, name));
    }
    Ok(lock.lock)
}

/// As Node looks for it: in the `node_modules` here, then in each one above.
fn find(lock: &Builder, from: &str, name: &str) -> Vec<Id> {
    let mut folder = from;
    loop {
        let slash = if folder.is_empty() { "" } else { "/" };
        if let Some(id) = lock.id(&format!("{folder}{slash}{MODULES}{name}")) {
            return vec![id];
        }
        if folder.is_empty() {
            return Vec::new();
        }
        folder = folder.rsplit_once('/').map_or("", |(above, _)| above);
    }
}

pub(crate) fn ranges(entry: &Map<String, Value>, parts: &[&str]) -> Ranges {
    let parts = parts.iter().filter_map(|part| entry.get(*part)?.as_object());
    let text = |range: &Value| range.as_str().unwrap_or_default().to_owned();
    parts.flatten().map(|(name, range)| (name.clone(), text(range))).collect()
}
