//! Paths as `node:path` treats them. A path in the index is relative to the
//! project and has `/` on every platform; a path on the disk is a `PathBuf`.

use std::path::{Component, Path, PathBuf};

/// Unlike the disk, it knows no links: `a/link/..` is `a`.
pub(crate) fn resolve(base: &Path, target: impl AsRef<Path>) -> PathBuf {
    let mut path = PathBuf::new();
    for part in base.join(target).components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                path.pop();
            }
            _ => path.push(part),
        }
    }
    path
}

pub(crate) fn real_path(path: &Path) -> PathBuf {
    existing_real_path(path).unwrap_or_else(|| resolve(path, ""))
}

/// `None` if there is nothing.
pub(crate) fn existing_real_path(path: &Path) -> Option<PathBuf> {
    let real = path.canonicalize().ok()?;
    // Windows answers with `\\?\C:\a`, which nobody else writes for `C:\a`.
    let plain = real.to_str().and_then(|real| real.strip_prefix(r"\\?\"));
    Some(match plain {
        Some(plain) if !plain.starts_with("UNC") => PathBuf::from(plain),
        _ => real,
    })
}

/// `None` for the project itself and for what is outside of it.
pub(crate) fn inside(root: &Path, path: &Path) -> Option<String> {
    let inside = path.strip_prefix(root).ok()?;
    let parts: Vec<_> = inside.iter().map(|part| part.to_string_lossy()).collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// The way from a folder to a path, with `..` if it leads out. `.` for itself.
pub(crate) fn relative(folder: &Path, path: &Path) -> String {
    let (from, to): (Vec<_>, Vec<_>) = (folder.iter().collect(), path.iter().collect());
    let same = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let up = from[same..].iter().map(|_| "..".into());
    let parts: Vec<_> = up.chain(to[same..].iter().map(|part| part.to_string_lossy())).collect();
    if parts.is_empty() { ".".to_owned() } else { parts.join("/") }
}

pub(crate) fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Keeps a `/` at the end, as Node does.
pub(crate) fn normalize(path: &str) -> String {
    let is_absolute = path.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if is_absolute => {}
            _ => parts.push(part),
        }
    }
    let end = if path.ends_with('/') && !parts.is_empty() { "/" } else { "" };
    match (is_absolute, parts.is_empty()) {
        (true, _) => format!("/{}{end}", parts.join("/")),
        (false, true) if path.ends_with('/') => "./".to_owned(),
        (false, true) => ".".to_owned(),
        (false, false) => format!("{}{end}", parts.join("/")),
    }
}

pub(crate) fn join(folder: &str, path: &str) -> String {
    match (folder.is_empty(), path.is_empty()) {
        (true, _) => normalize(path),
        (false, true) => normalize(folder),
        (false, false) => normalize(&format!("{folder}/{path}")),
    }
}

pub(crate) fn folder_of(path: &str) -> &str {
    let path = path.trim_end_matches('/');
    match path.rfind('/') {
        None => ".",
        Some(0) => "/",
        Some(slash) => &path[..slash],
    }
}

pub(crate) fn name_of(path: &str) -> &str {
    let path = path.trim_end_matches('/');
    &path[path.rfind('/').map_or(0, |slash| slash + 1)..]
}

pub(crate) fn extension(path: &str) -> &str {
    let name = name_of(path);
    match name.rfind('.') {
        None | Some(0) => "",
        Some(_) if name == ".." => "",
        Some(dot) => &name[dot..],
    }
}

/// Upper and lower case count. A file can also be called `.css` and no more.
pub(crate) fn ends_with_one(path: &str, ends: &[&str]) -> bool {
    ends.iter().any(|end| path.ends_with(end))
}

/// The folder itself and all above it, up to the project.
pub(crate) fn folders_up_from(folder: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(folder), |folder| (*folder != ".").then(|| folder_of(folder)))
}

pub(crate) fn is_in_folder(folder: &str, path: &str) -> bool {
    folder == "."
        || path.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_taken_apart_like_in_node() {
        for (path, folder, name, end) in [
            ("a", ".", "a", ""),
            ("a/b.d.ts", "a", "b.d.ts", ".ts"),
            ("/a", "/", "a", ""),
            ("a/.env", "a", ".env", ""),
            ("a/b./", "a", "b.", "."),
            ("..", ".", "..", ""),
        ] {
            assert_eq!((folder_of(path), name_of(path), extension(path)), (folder, name, end));
        }
    }

    #[test]
    fn a_way_can_lead_out_of_a_folder() {
        for (path, way) in [("/a/b/c", "c"), ("/a/b", "."), ("/a/c", "../c"), ("/", "../..")] {
            assert_eq!(relative(Path::new("/a/b"), Path::new(path)), way);
        }
    }

    #[test]
    fn paths_are_joined_like_in_node() {
        for (folder, path, joined) in [
            (".", "a", "a"),
            (".", ".", "."),
            ("a", "../../b", "../b"),
            ("a", "./b/", "a/b/"),
            ("", "", "."),
            ("a", "", "a"),
            ("/", "../a", "/a"),
        ] {
            assert_eq!(join(folder, path), joined);
        }
    }
}
