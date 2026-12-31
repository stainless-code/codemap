//! The files of a commit that count as there, though nobody has written them.

use std::cell::RefCell;
use std::fmt;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

use rustc_hash::FxHashMap;
use unicode_normalization::UnicodeNormalization;

use crate::Kind;

const MODULES: &str = "node_modules";

type Read = dyn Fn(&str) -> io::Result<Vec<u8>> + Send + Sync;

/// All files that a folder counts as having, also those that are on the disk.
pub struct Unwritten {
    root: PathBuf,
    ignores_case: bool,
    /// By their paths from `root`, in one spelling if the disk ignores case.
    paths: FxHashMap<String, There>,
    /// The names in each folder.
    names: FxHashMap<String, Vec<String>>,
    /// Where an installed package is, if it is a link into `root`.
    packages: Mutex<FxHashMap<PathBuf, Option<PathBuf>>>,
    read: Box<Read>,
}

struct There {
    path: String,
    /// Nothing for what only the disk knows, such as a link.
    kind: Option<Kind>,
}

thread_local! {
    static BESIDE: RefCell<Option<Arc<Unwritten>>> = const { RefCell::new(None) };
}

/// Whoever asks this door during `look`, on this thread, finds these files too.
pub fn beside<T>(files: Arc<Unwritten>, look: impl FnOnce() -> T) -> T {
    let before = BESIDE.replace(Some(files));
    let result = look();
    BESIDE.set(before);
    result
}

/// The files of [`beside`], for another thread that helps.
pub fn unwritten_here() -> Option<Arc<Unwritten>> {
    BESIDE.with_borrow(Clone::clone)
}

impl Unwritten {
    /// `root` is a real path. Each file has its path from there, and whether it
    /// is a plain one. `read` gives what is in a file that isn't on the disk.
    ///
    /// Nothing if the disk takes two of the names for one.
    pub fn new<'a>(
        root: &Path,
        files: impl Iterator<Item = (&'a str, bool)>,
        read: Box<Read>,
    ) -> Option<Self> {
        let mut all = Self {
            root: root.to_owned(),
            ignores_case: ignores_case(root),
            paths: FxHashMap::default(),
            names: FxHashMap::default(),
            packages: Mutex::default(),
            read,
        };
        for (path, is_plain) in files {
            all.add(path, is_plain.then_some(Kind::File))?;
        }
        Some(all)
    }

    fn add(&mut self, path: &str, kind: Option<Kind>) -> Option<()> {
        let key = self.key(path);
        if let Some(known) = self.paths.get(&key) {
            return (known.path == path && known.kind == kind).then_some(());
        }
        self.paths.insert(key, There { path: path.to_owned(), kind });
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
        self.names.entry(self.key(folder)).or_default().push(name.to_owned());
        if folder.is_empty() { Some(()) } else { self.add(folder, Some(Kind::Folder)) }
    }

    fn key(&self, path: &str) -> String {
        if self.ignores_case { fold(path) } else { path.to_owned() }
    }

    /// The path from `root`, behind the link of an installed package too.
    fn path_of(&self, path: &Path) -> Option<String> {
        let inside = |path: &Path| {
            let path = path.strip_prefix(&self.root).ok()?.to_str()?;
            Some(if cfg!(windows) { path.replace('\\', "/") } else { path.to_owned() })
        };
        let Some((package, rest)) = split_package(path) else { return inside(path) };
        let mut packages = self.packages.lock().unwrap_or_else(PoisonError::into_inner);
        let real =
            packages.entry(package).or_insert_with_key(|package| dunce::canonicalize(package).ok());
        let path = real.as_ref()?.join(rest);
        drop(packages);
        inside(&path).filter(|path| !path.split('/').any(|one| one == MODULES))
    }

    fn find(&self, path: &Path) -> Option<&There> {
        self.paths.get(&self.key(&self.path_of(path)?))
    }
}

/// `node_modules/lib` and `src/a.ts`. Nothing for the package itself.
fn split_package(path: &Path) -> Option<(PathBuf, PathBuf)> {
    let parts: Vec<Component> = path.components().collect();
    let at = parts.iter().rposition(|part| part.as_os_str() == MODULES)?;
    let name = parts.get(at + 1)?.as_os_str();
    let end = at + if name.as_encoded_bytes().starts_with(b"@") { 3 } else { 2 };
    (parts.len() > end).then(|| (parts[..end].iter().collect(), parts[end..].iter().collect()))
}

fn ask<T>(answer: impl FnOnce(&Unwritten) -> Option<T>) -> Option<T> {
    BESIDE.with_borrow(|files| files.as_deref().and_then(answer))
}

pub(crate) fn kind(path: &Path) -> Option<Kind> {
    ask(|files| files.find(path)?.kind)
}

/// The real path, as the commit spells it.
pub fn unwritten_path(path: &Path) -> Option<PathBuf> {
    ask(|files| {
        let there = files.find(path)?;
        there.kind.map(|_| files.root.join(&there.path))
    })
}

pub(crate) fn names(folder: &Path) -> Vec<String> {
    let names = ask(|files| files.names.get(&files.key(&files.path_of(folder)?)).cloned());
    names.unwrap_or_default()
}

/// Only for a file that isn't on the disk.
pub(crate) fn read(path: &Path) -> Option<io::Result<Vec<u8>>> {
    ask(|files| {
        let there = files.find(path)?;
        (there.kind == Some(Kind::File)).then(|| (files.read)(&there.path))
    })
}

impl fmt::Debug for Unwritten {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter
            .debug_struct("Unwritten")
            .field("root", &self.root)
            .field("paths", &self.paths.len())
            .finish_non_exhaustive()
    }
}

/// As `fold` in `codemap_project`.
fn fold(path: &str) -> String {
    if path.is_ascii() {
        path.to_ascii_lowercase()
    } else {
        path.nfc().collect::<String>().to_lowercase()
    }
}

/// The nearest folder whose name has letters tells.
fn ignores_case(folder: &Path) -> bool {
    folder.ancestors().find_map(|folder| {
        let name = folder.file_name()?.to_str()?;
        let upper = name.to_uppercase();
        let other = if name == upper { name.to_lowercase() } else { upper };
        let real = |path: &Path| dunce::canonicalize(path).ok();
        (other != name).then(|| real(&folder.with_file_name(other)) == real(folder))
    }) == Some(true)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::{exists, is_dir, is_file, read_to_string};

    fn with_files<T>(look: impl FnOnce(&Path) -> T) -> T {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap().join("files");
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/written.ts"), "written").unwrap();
        fs::write(root.join("extra.ts"), "extra").unwrap();
        let files =
            ["src/written.ts", "src/Unwritten.ts", "lib/deep/a.ts"].map(|path| (path, true));
        let read = |path: &str| Ok(format!("content of {path}").into_bytes());
        let files = Unwritten::new(&root, files.into_iter(), Box::new(read)).unwrap();
        beside(Arc::new(files), || look(&root))
    }

    #[test]
    fn a_file_counts_as_there_without_being_on_the_disk() {
        with_files(|root| {
            let at = |path: &str| root.join(path);
            assert!(is_file(&at("src/Unwritten.ts")) && is_file(&at("src/written.ts")));
            assert!(is_dir(&at("lib")) && is_dir(&at("lib/deep")) && is_file(&at("extra.ts")));
            assert!(!exists(&at("lib/a.ts")) && !exists(&root.with_file_name("lib")));
            let read = |path: &str| read_to_string(&at(path)).unwrap();
            assert_eq!(read("src/written.ts"), "written");
            assert_eq!(read("lib/deep/a.ts"), "content of lib/deep/a.ts");
            assert_eq!(crate::canonicalize(&at("lib/deep")).unwrap(), at("lib/deep"));
            let mut names = crate::names(&at("src"));
            names.sort_unstable();
            assert_eq!(names, ["Unwritten.ts", "written.ts"]);
            let mut entries = crate::entries(root);
            entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            let entries: Vec<_> = entries.iter().map(|(name, kind)| (&**name, *kind)).collect();
            let expected = [("extra.ts", Kind::File), ("lib", Kind::Folder), ("src", Kind::Folder)];
            assert_eq!(entries, expected);
        });
        assert!(!exists(Path::new("lib/deep/a.ts")));
    }

    #[test]
    fn another_thread_has_to_be_told() {
        with_files(|root| {
            let file = root.join("lib/deep/a.ts");
            let files = unwritten_here().unwrap();
            let (alone, told) = std::thread::scope(|scope| {
                let look = || (exists(&file), beside(files, || exists(&file)));
                scope.spawn(look).join().unwrap()
            });
            assert!(!alone && told);
        });
    }

    #[test]
    fn it_ignores_case_if_the_disk_does() {
        with_files(|root| {
            let disk_ignores_case = root.with_file_name("FILES").exists();
            let other = root.join("SRC/unwritten.ts");
            assert_eq!(is_file(&other), disk_ignores_case);
            let real = disk_ignores_case.then(|| root.join("src/Unwritten.ts"));
            assert_eq!(unwritten_path(&other), real);
            let twice = [("a.ts", true), ("A.ts", true)].into_iter();
            let read = |_: &str| Ok(Vec::new());
            assert_eq!(Unwritten::new(root, twice, Box::new(read)).is_none(), disk_ignores_case);
        });
    }

    #[cfg(unix)]
    #[test]
    fn a_package_of_the_project_is_followed() {
        with_files(|root| {
            fs::create_dir(root.join("node_modules")).unwrap();
            fs::create_dir(root.join("lib")).unwrap();
            let link = root.join("node_modules/lib");
            std::os::unix::fs::symlink(root.join("lib"), &link).unwrap();
            assert_eq!(crate::own_kind(&link).unwrap(), Kind::Link);
            assert!(is_file(&link.join("deep/a.ts")) && !exists(&link.join("a.ts")));
            assert_eq!(unwritten_path(&link.join("deep/a.ts")), Some(root.join("lib/deep/a.ts")));
        });
    }
}
