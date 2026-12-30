use std::fs::{self, Metadata};
use std::path::{Component, MAIN_SEPARATOR, Path, PathBuf};
use std::time::SystemTime;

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

/// Whether a link on the way to `path` leads out of `root`, or nobody knows
/// where. Without a link, the text of the path decides.
pub fn leads_out(root: &Path, path: &Path) -> bool {
    let root = resolve(root, "");
    let Ok(below) = resolve(&root, path).strip_prefix(&root).map(Path::to_owned) else {
        return true;
    };
    let real_root = dunce::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let mut current = root;
    for part in below.components() {
        current.push(part);
        let Ok(found) = fs::symlink_metadata(&current) else { return false };
        if found.is_symlink() {
            match dunce::canonicalize(&current) {
                Ok(real) if real.starts_with(&real_root) => current = real,
                _ => return true,
            }
        }
    }
    false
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

/// As [`in_project`], but a path that already counts from `root`, or that is
/// outside, stays as it is written.
pub fn in_project_or_as_written(root: &Path, path: &str) -> String {
    let found = in_project(root, path);
    let is_moved = Path::new(path).is_absolute() || found != normal(&with_slashes(path));
    if !is_moved || found == ".." || found.starts_with("../") {
        return path.to_owned();
    }
    let is_folder = path.ends_with('/') && !found.is_empty();
    if is_folder { found + "/" } else { found }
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

/// What tells whether somebody has changed a file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FileState {
    size: u64,
    modified: Option<SystemTime>,
    /// The number of the file, and when its settings changed.
    #[cfg(unix)]
    own: (u64, i64, i64),
}

/// Nothing if there is no file. Follows links.
pub fn state_of(path: &Path) -> Option<FileState> {
    let found = fs::metadata(path).ok()?;
    Some(FileState {
        size: found.len(),
        modified: found.modified().ok(),
        #[cfg(unix)]
        own: {
            use std::os::unix::fs::MetadataExt;
            (found.ino(), found.ctime(), found.ctime_nsec())
        },
    })
}

/// When the content or the settings of a file or folder changed, in
/// milliseconds since 1970.
pub fn changed_at(found: &Metadata) -> Option<i64> {
    let modified = found.modified().ok()?.duration_since(SystemTime::UNIX_EPOCH).ok()?;
    let modified = i64::try_from(modified.as_millis()).ok()?;
    #[cfg(unix)]
    let modified = {
        use std::os::unix::fs::MetadataExt;
        modified.max(found.ctime() * 1000 + found.ctime_nsec() / 1_000_000)
    };
    Some(modified)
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

#[cfg(all(test, unix))]
mod tests {
    use std::os::unix::fs::symlink;

    use super::*;

    #[test]
    fn follows_links_on_the_way() {
        let (inside, outside) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let root = inside.path();
        fs::create_dir(root.join("real")).unwrap();
        symlink("real", root.join("near")).unwrap();
        symlink(outside.path(), root.join("far")).unwrap();
        symlink("nowhere", root.join("broken")).unwrap();
        for path in ["", "real/a", "near/a", "new/a", "real/../a"] {
            assert!(!leads_out(root, &root.join(path)), "{path}");
        }
        for path in ["far", "far/a", "near/../far/a", "broken", "../a"] {
            assert!(leads_out(root, &root.join(path)), "{path}");
        }
    }
}
