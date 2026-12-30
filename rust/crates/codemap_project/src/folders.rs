//! The folders in which a new file would count.

use rustc_hash::FxHashSet;

use crate::{Config, paths};

/// Looks into every folder of the project, so that whoever notes it can see later
/// that a file is new. `closed` are those in which Git lists nothing.
pub fn look_at_folders(config: &Config, closed: &[String]) {
    let closed: FxHashSet<&str> =
        closed.iter().map(|folder| folder.trim_end_matches('/')).collect();
    let is_closed = |folder: &str| {
        closed.contains(folder) || paths::is_excluded(folder, &config.exclude_dir_names)
    };
    let mut open = vec![String::new()];
    while let Some(folder) = open.pop() {
        let place = config.root.join(&folder);
        let Ok(entries) = codemap_disk::read_dir(&place) else { continue };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            let name = entry.file_name();
            if name == ".gitignore" {
                drop(codemap_disk::metadata(&place.join(name)));
            } else if kind.is_dir() {
                let name = name.to_string_lossy();
                let path =
                    if folder.is_empty() { name.into_owned() } else { format!("{folder}/{name}") };
                if !is_closed(&path) {
                    open.push(path);
                }
            }
        }
    }
}
