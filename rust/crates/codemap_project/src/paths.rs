use std::fs::{self, Metadata};
use std::path::{Component, MAIN_SEPARATOR, Path, PathBuf};

use rustc_hash::FxHashSet;

use crate::git;

/// Without `.` and `..`, and without a look at the disk.
pub fn resolve(base: &Path, path: impl AsRef<Path>) -> PathBuf {
    let mut resolved = PathBuf::new();
    for part in base.join(path).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            part => resolved.push(part),
        }
    }
    resolved
}

/// With all links followed. What doesn't exist yet is added as it is written.
pub fn canonical(path: &Path) -> PathBuf {
    let Ok(absolute) = std::path::absolute(path) else { return path.to_owned() };
    let absolute = resolve(&absolute, "");
    for existing in absolute.ancestors() {
        if let Ok(real) = dunce::canonicalize(existing) {
            let missing = absolute.strip_prefix(existing).expect("an ancestor is a prefix");
            return if missing.as_os_str().is_empty() { real } else { real.join(missing) };
        }
    }
    absolute
}

/// The path below `root`, with `/` on every platform.
pub fn below(root: &Path, path: &Path) -> Option<String> {
    let path = path.strip_prefix(root).ok()?.to_string_lossy();
    Some(with_slashes(&path))
}

pub fn with_slashes(path: &str) -> String {
    if MAIN_SEPARATOR == '\\' { path.replace('\\', "/") } else { path.to_owned() }
}

/// A path that someone wrote, as a path below `root`. It may also count from
/// the top of the repository. A path outside starts with `../`.
pub fn in_project(root: &Path, path: &str) -> String {
    let written = Path::new(path);
    if written.is_absolute() {
        let found = below(root, &resolve(root, written))
            .or_else(|| below(&canonical(root), &canonical(written)));
        return found.unwrap_or_else(|| format!("../{path}"));
    }
    let candidate = normal(&with_slashes(path));
    let prefix = git::find_top(root).and_then(|top| below(&top, root)).unwrap_or_default();
    match candidate.strip_prefix(&prefix) {
        Some(rest) if !prefix.is_empty() && !root.join(&candidate).exists() => {
            match rest.strip_prefix('/') {
                Some(rest) => rest.to_owned(),
                None if rest.is_empty() => String::new(),
                None => candidate,
            }
        }
        _ => candidate,
    }
}

/// The start of all paths in a folder, `""` for the project itself.
pub(crate) fn in_folder(folder: &str) -> String {
    let folder = normal(folder);
    if folder.is_empty() { folder } else { folder + "/" }
}

/// `path.posix.normalize` of Node, without a slash at the end.
fn normal(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    parts.join("/")
}

/// Whether a path is the folder or in it. `""` holds everything.
pub fn is_below(folder: &str, path: &str) -> bool {
    folder.is_empty()
        || path.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// The way from a folder to a path, with `../` if it leads out.
pub fn way(folder: &Path, path: &Path) -> String {
    let (from, to): (Vec<_>, Vec<_>) = (folder.iter().collect(), path.iter().collect());
    let same = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let up = from[same..].iter().map(|_| "..".into());
    up.chain(to[same..].iter().map(|part| part.to_string_lossy())).collect::<Vec<_>>().join("/")
}

/// Whether a folder or the file itself has one of these names.
pub fn is_excluded(path: &str, names: &[String]) -> bool {
    path.split(['/', '\\']).any(|part| names.iter().any(|name| name == part))
}

/// Looks at files without following a link, also not in a folder above.
#[derive(Debug, Default)]
pub struct LinkFree {
    folders: FxHashSet<String>,
}

impl LinkFree {
    pub fn metadata(&mut self, root: &Path, path: &str) -> Option<Metadata> {
        if path.split('/').any(|part| matches!(part, "" | "." | "..")) {
            return None;
        }
        for (slash, _) in path.match_indices('/') {
            let folder = &path[..slash];
            if self.folders.contains(folder) {
                continue;
            }
            if !fs::symlink_metadata(root.join(folder)).ok()?.is_dir() {
                return None;
            }
            self.folders.insert(folder.to_owned());
        }
        let found = fs::symlink_metadata(root.join(path)).ok()?;
        (!found.is_symlink()).then_some(found)
    }

    /// Not a pipe either: it would be read forever.
    pub fn is_file(&mut self, root: &Path, path: &str) -> bool {
        self.metadata(root, path).is_some_and(|found| found.is_file())
    }
}
