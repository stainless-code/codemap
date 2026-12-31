//! The folders in which a new file would count.

use std::path::Path;

use codemap_disk::Folders;
use rustc_hash::FxHashSet;

use crate::{Config, paths};

/// Codemap wants no files from folders such as `dist`, but Git lists them if nobody
/// ignores them. A few cost nothing, and whoever needs the list of Git can remember
/// it then. A `node_modules` like that has thousands.
const MOST_EXCLUDED: usize = 100;

/// Looks into every folder of the project, so that whoever notes it can see later
/// that a file is new. `closed` are those in which Git lists nothing.
///
/// `known` are the folders of an earlier look with the same `closed`. Those that are as
/// they were don't have to be read again, which takes most of the time.
pub fn look_at_folders(config: &Config, closed: &[String], known: Option<&Folders>) {
    let closed: FxHashSet<&str> =
        closed.iter().map(|folder| folder.trim_end_matches('/')).collect();
    let mut open = vec![String::new()];
    let mut excluded = 0;
    while let Some(folder) = open.pop() {
        let place = config.root.join(&folder);
        let rules = place.join(".gitignore");
        let inside = if let Some((known, inside)) =
            known.and_then(|known| Some((known, known.inside(&place)?)))
        {
            if known.has(&rules) {
                codemap_disk::exists(&rules);
            }
            // Nobody remembers this one, because codemap writes there.
            let state_dir = config.state_dir.file_name().filter(|_| {
                config.state_dir.parent() == Some(&*place) && config.state_dir.is_dir()
            });
            let inside = inside.iter().copied().chain(state_dir);
            inside.map(|name| name.to_string_lossy().into_owned()).collect()
        } else {
            read(&place, &rules)
        };
        for name in inside {
            let path = if folder.is_empty() { name.clone() } else { format!("{folder}/{name}") };
            if closed.contains(&*path) || name == ".git" {
                continue;
            }
            if paths::is_excluded(&path, &config.exclude_dir_names) {
                if excluded == MOST_EXCLUDED {
                    codemap_disk::leave_out();
                    continue;
                }
                excluded += 1;
            }
            open.push(path);
        }
    }
}

/// The folders in one.
fn read(place: &Path, rules: &Path) -> Vec<String> {
    let mut folders = Vec::new();
    for entry in codemap_disk::read_dir(place).into_iter().flatten().flatten() {
        let name = entry.file_name();
        if Some(&*name) == rules.file_name() {
            codemap_disk::exists(rules);
        } else if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            folders.push(name.to_string_lossy().into_owned());
        }
    }
    folders
}
