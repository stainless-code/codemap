//! The paths of a commit that was written into a folder of its own.

use std::path::{Path, PathBuf};

/// What is below `from` counts as if it was below `to`. The `node_modules` of an
/// extracted commit are links into the project, and a resolver follows links.
#[derive(Clone, Debug)]
pub struct Moved {
    pub from: PathBuf,
    pub to: PathBuf,
}

pub(crate) fn follow(path: PathBuf, moved: &[Moved]) -> PathBuf {
    let found =
        moved.iter().find_map(|Moved { from, to }| Some((path.strip_prefix(from).ok()?, to)));
    match found {
        None => path,
        Some((rest, to)) if rest == Path::new("") => to.clone(),
        Some((rest, to)) => to.join(rest),
    }
}
