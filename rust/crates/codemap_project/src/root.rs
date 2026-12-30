use std::env;
use std::path::{Path, PathBuf};

use crate::{git, paths, state};

#[derive(Debug)]
pub struct ProjectRoot {
    pub path: PathBuf,
    /// It was found above the current folder, which is worth a note.
    pub is_above_here: bool,
}

/// `given` is the option `--root`.
pub fn choose_root(given: Option<&str>, state_dir: Option<&str>) -> ProjectRoot {
    let here = env::current_dir().unwrap_or_default();
    let named = given.map(str::to_owned).or_else(|| env::var("CODEMAP_ROOT").ok());
    if let Some(named) = named.filter(|named| !named.is_empty()) {
        return ProjectRoot { path: paths::resolve(&here, named), is_above_here: false };
    }
    let here = paths::canonical(&here);
    match find_around(&here, state_dir) {
        Some(root) if root != here => ProjectRoot { path: root, is_above_here: true },
        _ => ProjectRoot { path: here, is_above_here: false },
    }
}

fn find_around(here: &Path, state_dir: Option<&str>) -> Option<PathBuf> {
    let top = git::find_top(here)?;
    if top == here {
        return None;
    }
    let is_shared_by_all = state::folder(here, state_dir) == state::folder(&top, state_dir);
    let around = if is_shared_by_all { None } else { find_state(here, &top, state_dir) };
    around.or_else(|| git::tracks_files_in(here).then_some(top))
}

/// The nearest folder with a config, or else the topmost one with an index.
fn find_state(here: &Path, top: &Path, state_dir: Option<&str>) -> Option<PathBuf> {
    let mut topmost_indexed = None;
    for folder in here.ancestors() {
        let state = state::folder(folder, state_dir);
        if state::CONFIGS.iter().any(|name| state.join(name).exists()) {
            return Some(folder.to_owned());
        }
        if state.join(state::DATABASE).exists() {
            topmost_indexed = Some(folder.to_owned());
        }
        if folder == top {
            break;
        }
    }
    topmost_indexed
}
