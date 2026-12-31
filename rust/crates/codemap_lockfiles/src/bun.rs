use serde_json::Value;

use crate::npm::ranges;
use crate::{Builder, Id, Lock, Package, Unreadable, parse_json, split_name};

const ASKED: [&str; 4] =
    ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const NEEDED: [&str; 3] = ["dependencies", "optionalDependencies", "peerDependencies"];

pub(crate) fn read(text: &str) -> Result<Lock, Unreadable> {
    let file = parse_json(text)?;
    let part = |name: &str| file.get(name).and_then(Value::as_object);
    let (Some(packages), Some(workspaces)) = (part("packages"), part("workspaces")) else {
        return Err(Unreadable("it has no `packages` and `workspaces`".to_owned()));
    };
    let mut lock = Builder::default();
    let mut needs = Vec::new();
    for (key, entry) in packages {
        let Some([Value::String(id), details @ ..]) = entry.as_array().map(Vec::as_slice) else {
            continue;
        };
        let (name, version) = split_name(id).unwrap_or((id, ""));
        // A package of the project itself.
        if version.starts_with("workspace:") {
            continue;
        }
        lock.add(
            key,
            Package {
                name: name.to_owned(),
                version: version.to_owned(),
                // The version says it for all others too.
                source: String::new(),
                needs: Vec::new(),
            },
        );
        if let Some(manifest) = details.iter().find_map(Value::as_object) {
            needs.push((key.clone(), ranges(manifest, &NEEDED)));
        }
    }
    lock.link(needs, |lock, key, name, _| find(lock, key, name));
    for (folder, workspace) in workspaces {
        let Some(workspace) = workspace.as_object() else {
            continue;
        };
        let own_name = workspace.get("name").and_then(Value::as_str).unwrap_or_default();
        lock.add_folder(folder, &ranges(workspace, &ASKED), |lock, name, _| {
            find(lock, own_name, name)
        });
    }
    Ok(lock.lock)
}

/// `a/b` is the `b` that only `a` gets. `b` is the one for all others.
fn find(lock: &Builder, from: &str, name: &str) -> Vec<Id> {
    let mut parts: Vec<&str> = from.split('/').collect();
    loop {
        let key = [&parts[..], &[name]].concat().join("/");
        if let Some(id) = lock.id(key.trim_start_matches('/')) {
            return vec![id];
        }
        if parts.pop().is_none() {
            return Vec::new();
        }
        // `@scope/name` is one part.
        parts.pop_if(|part| part.starts_with('@'));
    }
}
