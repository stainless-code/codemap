//! `--changed-since`: only what a change touches.

use codemap_commits::{Place, changed_since};
use codemap_db::rusqlite::types::Value;
use codemap_project::{Config, Refusal};
use rustc_hash::FxHashSet;

/// The columns that name a file of the project.
pub(crate) const PATHS: [&str; 5] = ["path", "file_path", "from_path", "to_path", "resolved_path"];

/// Whether a row is about one of the files. One without any path stays.
pub(crate) fn touches<'a>(
    columns: &[String],
    files: &'a FxHashSet<String>,
) -> impl Fn(&Vec<Value>) -> bool + 'a {
    let places: Vec<usize> =
        PATHS.iter().filter_map(|path| columns.iter().position(|name| name == path)).collect();
    move |row| {
        let mut has_path = false;
        for place in &places {
            if let Value::Text(path) = &row[*place] {
                if files.contains(path) {
                    return true;
                }
                has_path = true;
            }
        }
        !has_path
    }
}

/// The files that a change touches: those that differ since `HEAD` left the
/// history of `since`, and what isn't committed yet.
pub fn files_changed_since(since: &str, config: &Config) -> Result<FxHashSet<String>, String> {
    let place = Place { root: &config.root, state_dir: &config.state_dir };
    changed_since(place, since, false).map_err(|Refusal(reason)| reason)
}
