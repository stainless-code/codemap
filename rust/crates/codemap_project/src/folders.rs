//! The folders in which a new file would count.

use rustc_hash::FxHashSet;

use crate::{Config, paths};

/// Codemap wants no files from folders such as `dist`, but Git lists them if nobody
/// ignores them. A few cost nothing, and whoever needs the list of Git can remember
/// it then. A `node_modules` like that has thousands.
const MOST_EXCLUDED: usize = 100;

/// Looks into every folder of the project, so that whoever notes it can see later
/// that a file is new. `closed` are those in which Git lists nothing.
pub fn look_at_folders(config: &Config, closed: &[String]) {
    let closed: FxHashSet<&str> =
        closed.iter().map(|folder| folder.trim_end_matches('/')).collect();
    let mut open = vec![String::new()];
    let mut excluded = 0;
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
                    if folder.is_empty() { name.to_string() } else { format!("{folder}/{name}") };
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
}
