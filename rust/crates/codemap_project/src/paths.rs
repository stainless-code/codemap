use std::borrow::Cow;
use std::fs::Metadata;
use std::path::{Component, MAIN_SEPARATOR, Path, PathBuf};
use std::time::SystemTime;

use codemap_disk::Kind;
use rustc_hash::FxHashSet;

use crate::git;

#[cfg(test)]
#[path = "../../../tasks/link.rs"]
mod link;

/// Without `.`, `..` and the `\\?\` of Windows, and without a look at the disk.
pub fn resolve(base: &Path, path: impl AsRef<Path>) -> PathBuf {
    let mut resolved = PathBuf::new();
    for part in dunce::simplified(&base.join(path)).components() {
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
        if let Ok(real) = codemap_disk::canonicalize(existing) {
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
    let real_root = codemap_disk::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let mut current = root;
    for part in below.components() {
        current.push(part);
        let Ok(kind) = codemap_disk::own_kind(&current) else { return false };
        if kind == Kind::Link {
            match codemap_disk::canonicalize(&current) {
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

/// `/` instead of the `\` of Windows, also for `\\?\C:\a`, which is `C:\a`.
pub fn with_slashes(path: &str) -> String {
    if MAIN_SEPARATOR != '\\' {
        return path.to_owned();
    }
    let plain = path.strip_prefix(r"\\?\").filter(|plain| !plain.starts_with("UNC"));
    plain.unwrap_or(path).replace('\\', "/")
}

/// A path that someone wrote, as a path below `root`. It may also count from
/// the top of the repository. A path outside starts with `../`.
pub fn in_project(root: &Path, path: &str) -> String {
    let typed = with_slashes(path);
    let written = Path::new(&typed);
    // Node takes `/a` for a full path on Windows too, `is_absolute` doesn't.
    if written.has_root() {
        let written = resolve(root, written);
        let found = below(root, &written).or_else(|| below(&canonical(root), &canonical(&written)));
        return found.unwrap_or_else(|| way(root, &written));
    }
    let candidate = normal(&typed);
    let prefix = git::find_top(root).and_then(|top| below(&top, root)).unwrap_or_default();
    match candidate.strip_prefix(&prefix) {
        Some(rest) if !prefix.is_empty() && !codemap_disk::exists(&root.join(&candidate)) => {
            match rest.strip_prefix('/') {
                Some(rest) => rest.to_owned(),
                None if rest.is_empty() => String::new(),
                None => candidate,
            }
        }
        _ => candidate,
    }
}

/// A name as Git lists it. `git diff --name-only` puts one with an umlaut, a tab
/// or a quote into quotes, with the bytes as numbers: `"a\\303\\261o.ts"`.
pub fn unquoted(listed: &str) -> Cow<'_, str> {
    let read = || {
        let quoted = listed.strip_prefix('"')?.strip_suffix('"')?;
        let mut bytes = quoted.bytes();
        let mut name = Vec::new();
        while let Some(byte) = bytes.next() {
            let byte = match byte {
                b'\\' => match bytes.next()? {
                    b'a' => 7,
                    b'b' => 8,
                    b't' => b'\t',
                    b'n' => b'\n',
                    b'v' => 11,
                    b'f' => 12,
                    b'r' => b'\r',
                    escaped @ (b'"' | b'\\') => escaped,
                    first => {
                        let digits = [first, bytes.next()?, bytes.next()?];
                        u8::from_str_radix(str::from_utf8(&digits).ok()?, 8).ok()?
                    }
                },
                byte => byte,
            };
            name.push(byte);
        }
        String::from_utf8(name).ok()
    };
    read().map_or(Cow::Borrowed(listed), Cow::Owned)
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
    let path = with_slashes(path);
    let is_moved = Path::new(&path).has_root() || found != normal(&path);
    if !is_moved || found == ".." || found.starts_with("../") {
        return path;
    }
    let is_folder = path.ends_with('/') && !found.is_empty();
    if is_folder { found + "/" } else { found }
}

/// `path.posix.normalize` of Node, without a slash at the end.
pub(crate) fn normal(path: &str) -> String {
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
    // As parts of a path, `C:` and `c:` are the same.
    let (from, to): (Vec<_>, Vec<_>) = (folder.components().collect(), path.components().collect());
    let same = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let up = from[same..].iter().map(|_| "..".into());
    let down = to[same..].iter().map(|part| part.as_os_str().to_string_lossy());
    up.chain(down).collect::<Vec<_>>().join("/")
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
    let found = codemap_disk::metadata(path).ok()?;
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
            if !codemap_disk::symlink_metadata(&root.join(folder)).ok()?.is_dir() {
                return None;
            }
            self.folders.insert(folder.to_owned());
        }
        let found = codemap_disk::symlink_metadata(&root.join(path)).ok()?;
        (!found.is_symlink()).then_some(found)
    }

    /// Not a pipe either: it would be read forever.
    pub fn is_file(&mut self, root: &Path, path: &str) -> bool {
        self.metadata(root, path).is_some_and(|found| found.is_file())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn a_full_path_leads_into_the_project_however_it_is_typed() {
        let folder = tempfile::tempdir().unwrap();
        let root = canonical(folder.path());
        fs::create_dir(root.join("src")).unwrap();
        let full = root.to_str().unwrap();
        let mut ways = vec![format!("{full}/src/new.ts"), format!("{full}/lib/../src/new.ts")];
        if cfg!(windows) {
            let (drive, rest) = full.split_at(1);
            let small = format!("{}{rest}", drive.to_lowercase());
            ways.push(format!(r"{full}\src\new.ts"));
            ways.push(format!(r"{small}\src\new.ts"));
            ways.push(format!("{}/src/new.ts", small.replace('\\', "/")));
            ways.push(format!(r"\\?\{full}\src\new.ts"));
            ways.push(format!(r"{}\src\new.ts", full.to_uppercase()));
            ways.push(format!("{}/src/new.ts", rest.trim_start_matches(':').replace('\\', "/")));
        }
        for typed in ways {
            assert_eq!(in_project(&root, &typed), "src/new.ts", "{typed}");
            assert_eq!(in_project_or_as_written(&root, &typed), "src/new.ts", "{typed}");
        }
        if cfg!(windows) {
            assert_eq!(in_project_or_as_written(&root, r"src\new.ts"), "src/new.ts");
            assert_eq!(resolve(&root, format!(r"\\?\{full}\src")), root.join("src"));
        }
    }

    #[test]
    fn a_name_in_quotes_is_the_name_itself() {
        for (listed, name) in [
            ("a b.ts", "a b.ts"),
            (r#""a\303\261o.ts""#, "a\u{f1}o.ts"),
            (r#""say \"hi\"\\\t.ts""#, "say \"hi\"\\\t.ts"),
            // Git wouldn't write these.
            ("\"", "\""),
            (r#""a\x.ts""#, r#""a\x.ts""#),
            (r#""a\377.ts""#, r#""a\377.ts""#),
            (r#""a\"#, r#""a\"#),
        ] {
            assert_eq!(unquoted(listed), name);
        }
    }

    /// What Git, a stack trace or a coverage report says counts from there.
    #[test]
    fn a_path_may_count_from_the_top_of_the_repository() {
        let folder = tempfile::tempdir().unwrap();
        let top = canonical(folder.path());
        let web = top.join("apps/web");
        for file in [".git/HEAD", "apps/web/src/main.ts", "apps/web/apps/web/twin.ts"] {
            let file = top.join(file);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "").unwrap();
        }
        for (typed, path, as_written) in [
            ("src/main.ts", "src/main.ts", "src/main.ts"),
            ("./src//main.ts", "src/main.ts", "./src//main.ts"),
            ("src/", "src", "src/"),
            ("apps/web/src/main.ts", "src/main.ts", "src/main.ts"),
            ("apps/web/src/gone.ts", "src/gone.ts", "src/gone.ts"),
            ("apps/web/src/", "src", "src/"),
            // The project has it at this very place.
            ("apps/web/twin.ts", "apps/web/twin.ts", "apps/web/twin.ts"),
            ("apps/web2/a.ts", "apps/web2/a.ts", "apps/web2/a.ts"),
            ("../api/a.ts", "../api/a.ts", "../api/a.ts"),
            ("https://a//b", "https:/a/b", "https://a//b"),
        ] {
            assert_eq!(in_project(&web, typed), path, "{typed}");
            assert_eq!(in_project_or_as_written(&web, typed), as_written, "{typed}");
        }
        assert_eq!(in_project(&top, "apps/web/src/main.ts"), "apps/web/src/main.ts");
    }

    #[test]
    fn a_full_path_outside_is_named_from_the_project() {
        let folder = tempfile::tempdir().unwrap();
        let top = canonical(folder.path());
        let root = top.join("app");
        fs::create_dir(&root).unwrap();
        for (path, expected) in [("application/x.ts", "../application/x.ts"), ("", "..")] {
            assert_eq!(in_project(&root, top.join(path).to_str().unwrap()), expected);
        }
    }

    #[test]
    fn follows_links_on_the_way() {
        let (inside, outside) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let root = inside.path();
        fs::create_dir(root.join("real")).unwrap();
        link::link("real", &root.join("near")).unwrap();
        link::link(outside.path(), &root.join("far")).unwrap();
        link::link("nowhere", &root.join("broken")).unwrap();
        for path in ["", "real/a", "near/a", "new/a", "real/../a"] {
            assert!(!leads_out(root, &root.join(path)), "{path}");
        }
        for path in ["far", "far/a", "near/../far/a", "broken", "../a"] {
            assert!(leads_out(root, &root.join(path)), "{path}");
        }
    }
}
