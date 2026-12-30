use std::env;
use std::path::{Path, PathBuf};

use crate::paths;

/// Paths that a person types count from the current folder, or else from the
/// project. Paths in the index count from the project.
#[derive(Clone, Debug)]
pub struct TypedPaths {
    root: PathBuf,
    here: PathBuf,
    is_here_root: bool,
}

impl TypedPaths {
    pub fn new(root: &Path) -> Self {
        Self::from(root, env::current_dir().unwrap_or_default())
    }

    fn from(root: &Path, here: PathBuf) -> Self {
        let is_here_root = root == here || paths::canonical(root) == paths::canonical(&here);
        Self { root: root.to_owned(), here, is_here_root }
    }

    /// A file, a folder or a pattern.
    pub fn in_project(&self, typed: &str) -> String {
        self.choose(typed, true)
    }

    /// A path that Git lists, from the current folder or from the top.
    pub fn in_project_from_git(&self, listed: &str) -> String {
        self.choose(listed, false)
    }

    /// What may be a name too, and is a path only if there is such a file.
    pub fn in_project_if_file(&self, typed: &str) -> String {
        self.moved(typed)
            .filter(|path| codemap_disk::is_file(&self.root.join(path)))
            .unwrap_or_else(|| typed.to_owned())
    }

    /// A file to read, which doesn't have to be in the project.
    pub fn to_open(&self, typed: &str) -> PathBuf {
        let here = paths::resolve(&self.here, typed);
        let in_project = paths::resolve(&self.root, typed);
        if !codemap_disk::exists(&here) && codemap_disk::exists(&in_project) {
            in_project
        } else {
            here
        }
    }

    fn moved(&self, typed: &str) -> Option<String> {
        if self.is_here_root || typed.is_empty() || Path::new(typed).has_root() {
            return None;
        }
        let place = paths::resolve(&self.here, typed);
        let path = paths::in_project(&self.root, &place.to_string_lossy());
        let is_folder = !path.is_empty() && typed.ends_with(['/', '\\']);
        is_inside(&path).then(|| if is_folder { path + "/" } else { path })
    }

    fn choose(&self, typed: &str, prefers_here: bool) -> String {
        let as_typed = || typed.to_owned();
        let Some(path) = self.moved(typed) else {
            return as_typed();
        };
        let missing = self.parts_missing(&path);
        let first = typed.split(['/', '\\']).next().unwrap_or_default();
        if missing > 0 && first.contains(['*', '?', '[', '{']) {
            return as_typed();
        }
        let unmoved = paths::in_project(&self.root, typed);
        if !is_inside(&unmoved) {
            return path;
        }
        let missing_unmoved = self.parts_missing(&unmoved);
        let is_here = missing < missing_unmoved || missing == missing_unmoved && prefers_here;
        if is_here { path } else { as_typed() }
    }

    /// How many parts at the end of the path aren't on the disk.
    fn parts_missing(&self, path: &str) -> usize {
        let folders = Path::new(path).ancestors().filter(|part| !part.as_os_str().is_empty());
        folders.take_while(|part| !codemap_disk::exists(&self.root.join(part))).count()
    }
}

fn is_inside(path: &str) -> bool {
    path != ".." && !path.starts_with("../") && !Path::new(path).has_root()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn a_path_counts_moved_or_else_from_the_project() {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        fs::create_dir_all(root.join("packages/a/src")).unwrap();
        for file in ["packages/a/src/x.ts", "packages/a/save", "top.ts"] {
            fs::write(root.join(file), "").unwrap();
        }
        let typed = TypedPaths::from(root, root.join("packages/a"));
        for (path, expected) in [
            ("src/x.ts", "packages/a/src/x.ts"),
            ("src/", "packages/a/src/"),
            ("src/new.ts", "packages/a/src/new.ts"),
            ("packages/a/src/x.ts", "packages/a/src/x.ts"),
            ("../../top.ts", "top.ts"),
            ("top.ts", "top.ts"),
            ("*.vue", "*.vue"),
            ("../../../outside.ts", "../../../outside.ts"),
        ] {
            assert_eq!(typed.in_project(path), expected, "{path}");
        }
        assert_eq!(typed.in_project_if_file("save"), "packages/a/save");
        assert_eq!(typed.in_project_if_file("src"), "src");
        assert_eq!(typed.to_open("top.ts"), root.join("top.ts"));
        assert_eq!(TypedPaths::from(root, root.to_owned()).in_project("src/"), "src/");
    }
}
