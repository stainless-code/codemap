use rustc_hash::FxHashMap;

use crate::lines::{self, unquoted};
use crate::{Builder, Id, Lock, Manifests, Package, Ranges, Unreadable, source, split_name};

const NEEDED: [&str; 2] = ["dependencies", "optionalDependencies"];

pub(crate) fn read(text: &str, manifests: &Manifests) -> Result<Lock, Unreadable> {
    let is_first = text.contains("# yarn lockfile v1");
    let file = lines::read(text, !is_first);
    if !is_first && file.get("__metadata").is_none() {
        return Err(Unreadable("codemap doesn't know this version of it".to_owned()));
    }
    let mut lock = Builder::default();
    let mut by_name: FxHashMap<String, Vec<Id>> = FxHashMap::default();
    let (mut needs, mut folders) = (Vec::new(), Vec::new());
    for entry in file.inside.iter().filter(|entry| entry.key != "__metadata") {
        let asked_as: Vec<&str> = entry.key.split(", ").map(unquoted).collect();
        let (Some(first), needed) = (asked_as.first(), entry.ranges(&NEEDED)) else {
            continue;
        };
        // `lib@npm:1.2.3`, or `app@workspace:packages/app` for one of the project.
        let resolution = entry.text("resolution");
        if let Some((_, folder)) = resolution.split_once("@workspace:") {
            let folder = if folder == "." { "" } else { folder };
            folders.push((folder.to_owned(), needed));
            continue;
        }
        let (name, _) = split_name(first).unwrap_or((first, ""));
        let source = match resolution {
            "" => source(entry.text("resolved")),
            // Also the hash of a patch.
            other => other.split_once("@npm:").map_or(other, |_| ""),
        };
        lock.add(
            first,
            Package {
                name: name.to_owned(),
                version: entry.text("version").to_owned(),
                source: source.to_owned(),
                needs: Vec::new(),
            },
        );
        let id = lock.lock.packages.len() - 1;
        lock.ids.extend(asked_as.iter().map(|asked| ((*asked).to_owned(), id)));
        by_name.entry(name.to_owned()).or_default().push(id);
        needs.push(((*first).to_owned(), needed));
    }
    let find = |lock: &Builder, name: &str, range: &str| {
        let keys = [format!("{name}@{range}"), format!("{name}@npm:{range}")];
        match keys.iter().find_map(|key| lock.id(key)) {
            Some(id) => vec![id],
            None if range.starts_with("workspace:") => Vec::new(),
            // `resolutions` can put another range in its place, so any can be meant.
            None => by_name.get(name).cloned().unwrap_or_default(),
        }
    };
    lock.link(needs, |lock, _, name, range| find(lock, name, range));
    if is_first {
        folders = manifests
            .iter()
            .map(|(folder, asked)| (folder.clone(), asked.clone()))
            .collect::<Vec<(String, Ranges)>>();
    }
    for (folder, asked) in folders {
        lock.add_folder(&folder, &asked, find);
    }
    Ok(lock.lock)
}
