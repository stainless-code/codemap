//! The one door to the disk for everything that decides whether an index is up
//! to date. See `README.md`.

mod compact;
mod planned;
mod state;
mod threads;
mod unwritten;

use std::cell::RefCell;
use std::ffi::OsString;
use std::fs::{self, DirEntry, File, FileType, Metadata, ReadDir};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

pub use planned::{Planned, is_planned};
use state::State;
pub use state::{Clock, Folders, Remembered};
pub use threads::{both, map};
pub use unwritten::{Unwritten, beside, unwritten_here, unwritten_path};

thread_local! {
    static OPEN: RefCell<Option<Notes>> = const { RefCell::new(None) };
}

/// What somebody looked at.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct Notes {
    paths: FxHashMap<PathBuf, Note>,
    is_doubtful: bool,
    has_left_out: bool,
    /// Folders that nobody may have changed during the look.
    still: Vec<PathBuf>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(from = "Was", into = "Was")]
struct Note {
    was: Was,
    /// How it was, if the look has asked for that. Then nobody has to ask again. Not for
    /// a link, and not in the text for another program.
    state: Option<State>,
}

/// Whether something was there.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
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
            open.add(notes);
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
    /// Those of a look that belongs to the same one.
    pub fn add(&mut self, notes: Self) {
        self.is_doubtful |= notes.is_doubtful;
        self.has_left_out |= notes.has_left_out;
        self.still.extend(notes.still);
        #[expect(clippy::iter_over_hash_type, reason = "the order doesn't matter")]
        for (path, note) in notes.paths {
            self.note(path, note);
        }
    }

    /// A path that counts in another way.
    pub fn forget(&mut self, path: &Path) {
        self.paths.remove(path);
    }

    fn note(&mut self, path: PathBuf, note: Note) {
        self.paths.entry(path).and_modify(|before| *before = before.and(note)).or_insert(note);
    }
}

impl From<Was> for Note {
    fn from(was: Was) -> Self {
        Self { was, state: None }
    }
}

impl From<Note> for Was {
    fn from(note: Note) -> Self {
        note.was
    }
}

impl Note {
    fn and(self, later: Self) -> Self {
        let is_same = self.state.is_none_or(|state| later.state.is_none_or(|other| other == state));
        let was = if is_same { self.was.and(later.was) } else { Was::Both };
        Self { was, state: self.state.or(later.state) }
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

fn note_as<T, N: Into<Note>>(
    path: &Path,
    found: io::Result<T>,
    was: impl FnOnce(&T) -> N,
) -> io::Result<T> {
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            let was = match &found {
                Ok(found) => was(found).into(),
                // A file that can't be read is there too.
                Err(_) if fs::symlink_metadata(path).is_ok() => Was::There.into(),
                Err(_) => Was::Missing.into(),
            };
            open.note(path.to_owned(), was);
        }
    });
    found
}

pub fn read(path: &Path) -> io::Result<Vec<u8>> {
    or_unwritten(path, note(path, planned::at(path).and_then(fs::read)))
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
    let read = planned::at(path)
        .and_then(File::open)
        .and_then(|file| file.take(most).read_to_end(&mut start));
    let mut start = or_unwritten(path, note(path, read.map(|_| start)))?;
    start.truncate(usize::try_from(most).unwrap_or(usize::MAX));
    Ok(start)
}

pub fn open(path: &Path) -> io::Result<File> {
    note(path, planned::at(path).and_then(File::open))
}

/// Follows links.
pub fn metadata(path: &Path) -> io::Result<Metadata> {
    note(path, planned::at(path).and_then(fs::metadata))
}

pub fn symlink_metadata(path: &Path) -> io::Result<Metadata> {
    note_as(path, planned::at_itself(path).and_then(fs::symlink_metadata), |found| Note {
        was: Was::There,
        state: State::to_keep(found).filter(|_| !is_planned()),
    })
}

/// The disk as it is, also while a move is planned. [`entries`] knows better.
pub fn read_dir(path: &Path) -> io::Result<ReadDir> {
    note(path, fs::read_dir(path))
}

pub fn read_link(path: &Path) -> io::Result<PathBuf> {
    note(path, planned::at_itself(path).and_then(fs::read_link))
}

/// Without the `\\?\` that Windows puts in front.
pub fn canonicalize(path: &Path) -> io::Result<PathBuf> {
    if let Some(real) = unwritten_path(path) {
        return Ok(real);
    }
    note_as(path, planned::real(path), |found| match fs::symlink_metadata(found) {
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
    let found = planned::at(path).and_then(fs::metadata);
    note_as(path, found.map(|found| Kind::from(found.file_type())), |kind| kind.was())
}

/// The same for a link itself.
pub fn own_kind(path: &Path) -> io::Result<Kind> {
    if let Some(kind) = unwritten::kind(path) {
        return Ok(kind);
    }
    let found = planned::at_itself(path).and_then(fs::symlink_metadata);
    note_as(path, found.map(|found| Kind::from(found.file_type())), |kind| kind.was())
}

impl From<FileType> for Kind {
    #[expect(clippy::filetype_is_file, reason = "a pipe is something else")]
    fn from(found: FileType) -> Self {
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

impl Kind {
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

/// What a folder has, as the disk spells it, in no particular order. A link is
/// a link. Nothing for a folder that can't be read.
pub fn entries(folder: &Path) -> Vec<(String, Kind)> {
    let text = |name: OsString| name.to_string_lossy().into_owned();
    let kind_of = |name: &String| own_kind(&folder.join(name)).unwrap_or(Kind::Other);
    if let Some(names) = planned::names(folder) {
        let names = note(folder, names).unwrap_or_default();
        return names.into_iter().map(text).map(|name| (name.clone(), kind_of(&name))).collect();
    }
    let on_disk = read_dir(folder).into_iter().flatten().flatten();
    let entry =
        |entry: DirEntry| Some((text(entry.file_name()), Kind::from(entry.file_type().ok()?)));
    let mut entries: FxHashMap<String, Kind> = on_disk.filter_map(entry).collect();
    for name in unwritten::names(folder) {
        entries.entry(name).or_insert_with_key(kind_of);
    }
    entries.into_iter().collect()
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
    entries(folder).into_iter().map(|(name, _)| name).collect()
}
