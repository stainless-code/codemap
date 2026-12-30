//! The one door to the disk for everything that decides whether an index is up
//! to date. See `README.md`.

mod state;
mod unwritten;

use std::cell::RefCell;
use std::fs::{self, File, Metadata, ReadDir};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};

use rustc_hash::{FxHashMap, FxHashSet};

pub use state::{Clock, Remembered};
pub use unwritten::{Unwritten, beside, unwritten_path};

thread_local! {
    static OPEN: RefCell<Option<Notes>> = const { RefCell::new(None) };
}

/// What somebody looked at.
#[derive(Debug, Default)]
pub struct Notes {
    paths: FxHashMap<PathBuf, Was>,
    is_doubtful: bool,
}

/// Whether something was there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Was {
    There,
    Missing,
    /// It came or went during the look.
    Both,
}

/// Notes every path that `look` asks for through this door, on this thread.
pub fn noting<T>(look: impl FnOnce() -> T) -> (T, Notes) {
    let before = OPEN.replace(Some(Notes::default()));
    let result = look();
    let notes = OPEN.replace(before).unwrap_or_default();
    (result, notes)
}

/// Whether somebody wants to know. Another thread that helps has to note for
/// itself, and hand it over with [`add`].
pub fn is_noting() -> bool {
    OPEN.with_borrow(Option::is_some)
}

pub fn add(notes: Notes) {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            open.is_doubtful |= notes.is_doubtful;
            #[expect(clippy::iter_over_hash_type, reason = "the order doesn't matter")]
            for (path, was) in notes.paths {
                open.note(path, was);
            }
        }
    });
}

/// The look depends on something that nobody can find again. So nothing of it is
/// remembered.
pub fn doubt() {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            open.is_doubtful = true;
        }
    });
}

impl Notes {
    /// A path that counts in another way.
    pub fn forget(&mut self, path: &Path) {
        self.paths.remove(path);
    }

    fn note(&mut self, path: PathBuf, was: Was) {
        self.paths
            .entry(path)
            .and_modify(|before| {
                if *before != was {
                    *before = Was::Both;
                }
            })
            .or_insert(was);
    }
}

fn note<T>(path: &Path, found: io::Result<T>) -> io::Result<T> {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            // A file that can't be read is there too.
            let is_there = found.is_ok() || fs::symlink_metadata(path).is_ok();
            open.note(path.to_owned(), if is_there { Was::There } else { Was::Missing });
        }
    });
    found
}

pub fn read(path: &Path) -> io::Result<Vec<u8>> {
    or_unwritten(path, note(path, fs::read(path)))
}

fn or_unwritten(path: &Path, found: io::Result<Vec<u8>>) -> io::Result<Vec<u8>> {
    found.or_else(|error| unwritten::read(path).unwrap_or(Err(error)))
}

/// Nothing but text.
pub fn read_to_string(path: &Path) -> io::Result<String> {
    String::from_utf8(read(path)?).map_err(|error| io::Error::new(ErrorKind::InvalidData, error))
}

/// The first bytes, at most so many.
pub fn read_start(path: &Path, most: u64) -> io::Result<Vec<u8>> {
    let mut start = Vec::new();
    let read = File::open(path).and_then(|file| file.take(most).read_to_end(&mut start));
    let mut start = or_unwritten(path, note(path, read.map(|_| start)))?;
    start.truncate(usize::try_from(most).unwrap_or(usize::MAX));
    Ok(start)
}

pub fn open(path: &Path) -> io::Result<File> {
    note(path, File::open(path))
}

/// Follows links.
pub fn metadata(path: &Path) -> io::Result<Metadata> {
    note(path, fs::metadata(path))
}

pub fn symlink_metadata(path: &Path) -> io::Result<Metadata> {
    note(path, fs::symlink_metadata(path))
}

pub fn read_dir(path: &Path) -> io::Result<ReadDir> {
    note(path, fs::read_dir(path))
}

pub fn read_link(path: &Path) -> io::Result<PathBuf> {
    note(path, fs::read_link(path))
}

/// Without the `\\?\` that Windows puts in front.
pub fn canonicalize(path: &Path) -> io::Result<PathBuf> {
    unwritten_path(path).map_or_else(|| note(path, dunce::canonicalize(path)), Ok)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    File,
    Folder,
    Link,
    /// A pipe, for example.
    Other,
}

/// What is there, behind a link too. Whoever only asks whether something is there
/// asks this: a file that counts without being on the disk needs only one place.
pub fn kind(path: &Path) -> io::Result<Kind> {
    unwritten::kind(path).map_or_else(|| metadata(path).map(|found| Kind::of(&found)), Ok)
}

/// The same for a link itself.
pub fn own_kind(path: &Path) -> io::Result<Kind> {
    unwritten::kind(path).map_or_else(|| symlink_metadata(path).map(|found| Kind::of(&found)), Ok)
}

impl Kind {
    fn of(found: &Metadata) -> Self {
        if found.is_file() {
            Self::File
        } else if found.is_dir() {
            Self::Folder
        } else if found.is_symlink() {
            Self::Link
        } else {
            Self::Other
        }
    }
}

pub fn exists(path: &Path) -> bool {
    kind(path).is_ok()
}

pub fn is_file(path: &Path) -> bool {
    kind(path).is_ok_and(|kind| kind == Kind::File)
}

pub fn is_dir(path: &Path) -> bool {
    kind(path).is_ok_and(|kind| kind == Kind::Folder)
}

/// The names in a folder as the disk spells them, in no particular order.
pub fn names(folder: &Path) -> Vec<String> {
    let entries = read_dir(folder).into_iter().flatten().flatten();
    let mut names: Vec<String> =
        entries.map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    let on_disk: FxHashSet<String> = names.iter().cloned().collect();
    names.extend(unwritten::names(folder).into_iter().filter(|name| !on_disk.contains(name)));
    names
}
