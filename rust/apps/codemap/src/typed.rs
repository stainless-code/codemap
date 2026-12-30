//! Paths that someone typed. They count from the current folder or from the
//! project, whichever fits.

use std::env;
use std::path::{Path, PathBuf};

use codemap_project::paths;

pub(crate) struct TypedPaths {
    root: PathBuf,
    here: PathBuf,
    is_here_root: bool,
}

/// Which one is meant if both exist.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Preferred {
    Here,
    Project,
}

impl TypedPaths {
    pub(crate) fn new(root: &Path) -> Self {
        let here = env::current_dir().unwrap_or_default();
        let is_here_root = root == here || paths::canonical(root) == paths::canonical(&here);
        Self { root: root.to_owned(), here, is_here_root }
    }

    /// As a path in the project.
    pub(crate) fn in_project(&self, typed: &str) -> String {
        self.choose(typed, Preferred::Here)
    }

    /// Only if there is such a file: the text could also be a name.
    pub(crate) fn in_project_if_file(&self, typed: &str) -> String {
        let path = self.from_here(typed).filter(|path| self.root.join(path).is_file());
        path.unwrap_or_else(|| typed.to_owned())
    }

    fn choose(&self, typed: &str, preferred: Preferred) -> String {
        let Some(path) = self.from_here(typed) else { return typed.to_owned() };
        let missing = self.parts_missing(&path);
        if missing > 0 && starts_with_pattern(typed) {
            return typed.to_owned();
        }
        let unmoved = paths::in_project(&self.root, typed);
        if !is_in_project(&unmoved) {
            return path;
        }
        let missing_unmoved = self.parts_missing(&unmoved);
        let is_here =
            missing < missing_unmoved || missing == missing_unmoved && preferred == Preferred::Here;
        if is_here { path } else { typed.to_owned() }
    }

    /// Nothing if it can't count from the current folder.
    fn from_here(&self, typed: &str) -> Option<String> {
        if self.is_here_root || typed.is_empty() || Path::new(typed).is_absolute() {
            return None;
        }
        let path = paths::resolve(&self.here, typed);
        let path = paths::in_project(&self.root, &path.to_string_lossy());
        if !is_in_project(&path) {
            return None;
        }
        let is_folder = !path.is_empty() && typed.ends_with(['/', '\\']);
        Some(if is_folder { format!("{path}/") } else { path })
    }

    /// How many parts at the end don't exist.
    fn parts_missing(&self, path: &str) -> usize {
        let folders = Path::new(path).ancestors().filter(|part| !part.as_os_str().is_empty());
        folders.take_while(|part| !self.root.join(part).exists()).count()
    }
}

fn is_in_project(path: &str) -> bool {
    path != ".." && !path.starts_with("../") && !Path::new(path).is_absolute()
}

/// `*.ts`, `{a,b}/c`
fn starts_with_pattern(typed: &str) -> bool {
    let first = typed.split(['/', '\\']).next().unwrap_or(typed);
    first.contains(['*', '?', '[', '{'])
}
