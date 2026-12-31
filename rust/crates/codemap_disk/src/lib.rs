//! The one door to the disk for everything that decides whether an index is up
//! to date. See `README.md`.

mod state;
mod threads;
mod unwritten;

use std::cell::RefCell;
use std::fs::{self, File, Metadata, ReadDir};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};

use rustc_hash::{FxHashMap, FxHashSet};

pub use state::{Clock, Remembered};
pub use threads::{both, map};
pub use unwritten::{Unwritten, beside, unwritten_here, unwritten_path};

thread_local! {
    static OPEN: RefCell<Option<Notes>> = const { RefCell::new(None) };
}

/// What somebody looked at.
#[derive(Debug, Default)]
pub struct Notes {
    paths: FxHashMap<PathBuf, Was>,
    is_doubtful: bool,
    has_left_out: bool,
    /// Folders that nobody may have changed during the look.
    still: Vec<PathBuf>,
}

/// Whether something was there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Was {
    There,
    /// A folder, and nobody has read the names in it. So they may change.
    Folder,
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
            open.has_left_out |= notes.has_left_out;
            open.still.extend(notes.still);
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

/// No name in the folder may come or go during the look. Whatever happens in it later
/// doesn't matter. Gives whether there is one.
pub fn stays_still(folder: &Path) -> bool {
    let is_there = fs::metadata(folder).is_ok_and(|found| found.is_dir());
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open.as_mut().filter(|_| is_there) {
            open.still.push(folder.to_owned());
        }
    });
    is_there
}

/// There are files that the look doesn't depend on, but maybe somebody else. See
/// [`Remembered::has_left_out`].
pub fn leave_out() {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            open.has_left_out = true;
        }
    });
}

impl Notes {
    /// A path that counts in another way.
    pub fn forget(&mut self, path: &Path) {
        self.paths.remove(path);
    }

    fn note(&mut self, path: PathBuf, was: Was) {
        self.paths.entry(path).and_modify(|before| *before = before.and(was)).or_insert(was);
    }
}

impl Was {
    fn and(self, later: Self) -> Self {
        match (self, later) {
            (one, other) if one == other => one,
            (Self::There, Self::Folder) | (Self::Folder, Self::There) => Self::There,
            _ => Self::Both,
        }
    }
}

fn note<T>(path: &Path, found: io::Result<T>) -> io::Result<T> {
    note_as(path, found, |_| Was::There)
}

fn note_as<T>(path: &Path, found: io::Result<T>, was: impl FnOnce(&T) -> Was) -> io::Result<T> {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            let was = match &found {
                Ok(found) => was(found),
                // A file that can't be read is there too.
                Err(_) if fs::symlink_metadata(path).is_ok() => Was::There,
                Err(_) => Was::Missing,
            };
            open.note(path.to_owned(), was);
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
    if let Some(real) = unwritten_path(path) {
        return Ok(real);
    }
    note_as(path, dunce::canonicalize(path), |found| match fs::symlink_metadata(found) {
        Ok(found) if found.is_dir() => Was::Folder,
        _ => Was::There,
    })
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
    if let Some(kind) = unwritten::kind(path) {
        return Ok(kind);
    }
    note_as(path, fs::metadata(path).map(|found| Kind::of(&found)), |kind| kind.was())
}

/// The same for a link itself.
pub fn own_kind(path: &Path) -> io::Result<Kind> {
    if let Some(kind) = unwritten::kind(path) {
        return Ok(kind);
    }
    note_as(path, fs::symlink_metadata(path).map(|found| Kind::of(&found)), |kind| kind.was())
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

    fn was(self) -> Was {
        if self == Self::Folder { Was::Folder } else { Was::There }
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

/// Whether it is a name of the null device on Windows. The disk says nothing about it
/// there, and a folder in front of it changes the name. Elsewhere it is a path like any
/// other.
pub fn is_null_on_windows(path: &Path) -> bool {
    // Git for Windows knows the last one, too.
    let names = ["NUL", r"\\.\NUL", "/dev/null"];
    cfg!(windows) && names.iter().any(|name| path.as_os_str().eq_ignore_ascii_case(name))
}

/// Whether a program has marked the folder as its cache, as Cargo does with `target`.
/// Nothing in it says anything about the project.
/// <https://bford.info/cachedir/>
pub fn is_cache(folder: &Path) -> bool {
    const SIGNATURE: &[u8] = b"Signature: 8a477f597d28d172789f06886806bc55";
    let tag = read_start(&folder.join("CACHEDIR.TAG"), SIGNATURE.len() as u64);
    tag.is_ok_and(|tag| tag == SIGNATURE)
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

/// Each name in a folder, and whether that is a folder itself, behind a link too.
pub fn entries(folder: &Path) -> Vec<(String, bool)> {
    let on_disk = read_dir(folder).into_iter().flatten().flatten().filter_map(|entry| {
        let name = entry.file_name().into_string().ok()?;
        let kind = entry.file_type().ok()?;
        Some((name, kind.is_dir() || kind.is_symlink() && is_dir(&entry.path())))
    });
    let mut entries: FxHashMap<String, bool> = on_disk.collect();
    for name in unwritten::names(folder) {
        entries.entry(name).or_insert_with_key(|name| is_dir(&folder.join(name)));
    }
    entries.into_iter().collect()
}
