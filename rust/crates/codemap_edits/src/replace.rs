//! Replaces the text of files, and gives files new places: all of it or nothing.
//!
//! Each new text is written beside its file and then takes its name, so nobody
//! ever sees half of one, also not after a run that was killed. It is on the
//! disk before it gets the name, so a power cut leaves the old or the new text.

use std::collections::BTreeSet;
use std::fs::{self, File, Metadata};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use codemap_project::paths;
use rayon::prelude::*;
use rustc_hash::FxHashMap;
#[cfg(unix)]
use rustix::io::Errno;
use tempfile::TempPath;

use crate::Problem;
use crate::answer::Reason;

/// Beside the file, where a rename can't leave the disk.
const START: &str = ".codemap-apply-";

/// On Windows, a file that somebody reads can't be replaced. Reading takes a
/// moment, so it is tried again for a second.
const WAITS: [u64; 6] = [10, 20, 50, 120, 300, 500];

pub(crate) struct NewText<'a> {
    /// Below the project, to be shown.
    pub(crate) name: &'a str,
    /// The real path.
    pub(crate) path: PathBuf,
    pub(crate) before: &'a str,
    pub(crate) after: String,
}

/// A file that isn't there yet.
pub(crate) struct NewFile<'a> {
    pub(crate) name: &'a str,
    /// The real path.
    pub(crate) path: PathBuf,
    pub(crate) text: String,
}

/// A file that gets a new place, after all texts are replaced.
pub(crate) struct NewPlace<'a> {
    pub(crate) name: &'a str,
    /// Real paths.
    pub(crate) from: PathBuf,
    pub(crate) to: PathBuf,
    /// Of the text that somebody has read.
    pub(crate) hash: Option<String>,
}

#[derive(Default)]
pub(crate) struct Changes<'a> {
    pub(crate) texts: Vec<NewText<'a>>,
    pub(crate) files: Vec<NewFile<'a>>,
    pub(crate) places: Vec<NewPlace<'a>>,
    /// Folders that go if nothing is left in them, the deepest one first.
    pub(crate) emptied: Vec<PathBuf>,
}

/// A file that somebody else changed after it was read.
pub(crate) struct Late<'a> {
    pub(crate) name: &'a str,
    pub(crate) reason: Reason,
    pub(crate) text: Option<String>,
}

enum Stop<'a> {
    Late(Late<'a>),
    Failed(io::Error),
}

/// Gives the files that changed in the meantime. Then nothing was written.
pub(crate) fn make_all<'a>(changes: &'a Changes<'a>) -> Result<Vec<Late<'a>>, Problem> {
    let Changes { texts, files, places, emptied } = changes;
    // At once, because the disk takes milliseconds to confirm each file.
    let written: Vec<_> =
        texts.par_iter().map(|text| write_beside(&text.path, &text.after)).collect();
    let mut late: Vec<_> = texts.iter().filter_map(find_change).collect();
    late.extend(files.iter().filter_map(find_taken));
    late.extend(places.iter().filter_map(|place| find_obstacle(place, None)));
    if !late.is_empty() || (texts.is_empty() && files.is_empty() && places.is_empty()) {
        return Ok(late);
    }
    let written = texts
        .iter()
        .zip(written)
        .map(|(text, written)| written.map_err(|error| not_written(text.name, &error)))
        .collect::<Result<Vec<_>, _>>()?;
    let folders = folders_of(changes);
    let first =
        texts.first().map(|text| text.name).or_else(|| places.first().map(|place| place.name));
    let first = first.or_else(|| files.first().map(|file| file.name));
    empty_cache(&folders).map_err(|error| not_written(first.unwrap_or_default(), &error))?;
    let mut done = Done::default();
    if let Err((name, stop)) = done.make(changes, &written) {
        let kept = done.undo(changes);
        let problem = match stop {
            Stop::Late(late) if kept.is_empty() => return Ok(vec![late]),
            Stop::Late(late) => format!("{}: {}", late.name, late.reason.text()),
            Stop::Failed(error) if kept.is_empty() => return Err(not_written(name, &error)),
            Stop::Failed(error) => format!("{name}: {error}"),
        };
        return Err(Problem::Refused(format!(
            "codemap apply: stopped at {problem}. These files are changed already and could not be changed back: {}.",
            kept.join(", ")
        )));
    }
    for folder in emptied {
        // One with other files stays.
        drop(fs::remove_dir(folder));
    }
    // If this fails, the files are still whole, with the old or the new text.
    let folders = folders_of(changes);
    drop(sync_folders(&folders).and_then(|()| empty_cache(&folders)));
    Ok(Vec::new())
}

/// How far a run has come, for the way back.
#[derive(Default)]
struct Done {
    texts: usize,
    files: usize,
    places: usize,
    new_folders: Vec<PathBuf>,
}

impl Done {
    fn make<'a>(
        &mut self,
        changes: &'a Changes<'a>,
        written: &[TempPath],
    ) -> Result<(), (&'a str, Stop<'a>)> {
        for (text, written) in changes.texts.iter().zip(written) {
            // Again, because the files before this one took their time.
            if let Some(late) = find_change(text) {
                return Err((text.name, Stop::Late(late)));
            }
            rename(written, &text.path).map_err(|error| (text.name, Stop::Failed(error)))?;
            self.texts += 1;
        }
        for file in &changes.files {
            if let Some(late) = find_taken(file) {
                return Err((file.name, Stop::Late(late)));
            }
            self.write_new(file).map_err(|error| (file.name, Stop::Failed(error)))?;
            self.files += 1;
        }
        let new_texts: FxHashMap<&Path, &str> =
            changes.texts.iter().map(|text| (&*text.path, &*text.after)).collect();
        for place in &changes.places {
            let new_text = new_texts.get(&*place.from).copied();
            if let Some(late) = find_obstacle(place, new_text) {
                return Err((place.name, Stop::Late(late)));
            }
            self.give(place).map_err(|error| (place.name, Stop::Failed(error)))?;
            self.places += 1;
        }
        Ok(())
    }

    fn write_new(&mut self, file: &NewFile) -> io::Result<()> {
        self.make_folders(&file.path)?;
        let folder = file.path.parent().unwrap_or(&file.path);
        let mut builder = tempfile::Builder::new();
        // As for any new file, the system takes some of them away.
        #[cfg(unix)]
        builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o666));
        let mut new = builder.prefix(START).suffix(".tmp").tempfile_in(folder)?;
        new.write_all(file.text.as_bytes())?;
        sync(new.as_file())?;
        let new = new.into_temp_path();
        rename_to_free(&new, &file.path)
    }

    fn give(&mut self, place: &NewPlace) -> io::Result<()> {
        self.make_folders(&place.to)?;
        rename_to_free(&place.from, &place.to)
    }

    fn make_folders(&mut self, path: &Path) -> io::Result<()> {
        let missing = path.ancestors().skip(1).take_while(|folder| !folder.exists());
        let missing: Vec<_> = missing.map(Path::to_owned).collect();
        for folder in missing.into_iter().rev() {
            fs::create_dir(&folder)?;
            self.new_folders.push(folder);
        }
        Ok(())
    }

    /// Gives the files that stay changed, because they changed again or can't be
    /// written.
    fn undo<'a>(&self, changes: &'a Changes<'a>) -> Vec<&'a str> {
        let places = changes.places[..self.places].iter().rev();
        let kept = places.filter(|place| rename_to_free(&place.to, &place.from).is_err());
        let mut kept: Vec<_> = kept.map(|place| place.name).collect();
        let is_ours =
            |file: &NewFile| fs::read(&file.path).is_ok_and(|bytes| bytes == file.text.as_bytes());
        let files = changes.files[..self.files].iter();
        let stays = files.filter(|file| !is_ours(file) || fs::remove_file(&file.path).is_err());
        kept.extend(stays.map(|file| file.name));
        for folder in self.new_folders.iter().rev() {
            drop(fs::remove_dir(folder));
        }
        kept.extend(undo(&changes.texts[..self.texts]));
        kept
    }
}

fn find_taken<'a>(file: &'a NewFile<'a>) -> Option<Late<'a>> {
    let is_taken = fs::symlink_metadata(&file.path).is_ok();
    is_taken.then_some(Late { name: file.name, reason: Reason::NewPlaceTaken, text: None })
}

/// Why a file can't get its new place.
fn find_obstacle<'a>(place: &'a NewPlace<'a>, new_text: Option<&str>) -> Option<Late<'a>> {
    let late = |reason| Some(Late { name: place.name, reason, text: None });
    let is_there = fs::symlink_metadata(&place.from).is_ok();
    if !is_there {
        return late(Reason::FileMissing);
    }
    let folder = place.from.parent().unwrap_or(&place.from);
    if paths::canonical(folder) != folder {
        return late(Reason::Symlink);
    }
    if !is_free(&place.from, &place.to) {
        return late(Reason::NewPlaceTaken);
    }
    let hash = new_text.map(codemap_text::hash).or_else(|| place.hash.clone())?;
    match fs::read(&place.from) {
        Ok(bytes) if codemap_text::hash(&String::from_utf8_lossy(&bytes)) == hash => None,
        Ok(_) => late(Reason::FileChanged),
        Err(_) => late(Reason::FileMissing),
    }
}

/// On a disk that ignores case, `Button.ts` is there under the name `button.ts`
/// too, and may get it.
pub(crate) fn is_free(from: &Path, to: &Path) -> bool {
    let Ok(found) = fs::symlink_metadata(to) else { return true };
    !found.is_symlink()
        && dunce::canonicalize(to)
            .is_ok_and(|real| dunce::canonicalize(from).is_ok_and(|from| from == real))
}

/// Never replaces another file, not even one that came a moment ago, as far as
/// the disk can do that.
fn rename_to_free(from: &Path, to: &Path) -> io::Result<()> {
    if fs::symlink_metadata(to).is_ok() {
        return if is_free(from, to) {
            rename(from, to)
        } else {
            Err(io::ErrorKind::AlreadyExists.into())
        };
    }
    #[cfg(any(target_vendor = "apple", target_os = "linux"))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        match renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE) {
            Err(Errno::INVAL | Errno::NOTSUP | Errno::NOSYS) => {}
            done => return done.map_err(io::Error::from),
        }
    }
    rename(from, to)
}

fn not_written(name: &str, error: &io::Error) -> Problem {
    let help = if is_in_use(error) {
        " If another program has it open, close it and try again."
    } else {
        ""
    };
    Problem::Refused(format!(
        "codemap apply: {name} can't be written: {error}. No file was changed.{help}"
    ))
}

/// Gives the files that keep their new text, because they changed again or
/// can't be written.
fn undo<'a>(done: &'a [NewText<'a>]) -> Vec<&'a str> {
    let restore = |text: &NewText| {
        let is_ours = fs::read(&text.path)? == text.after.as_bytes();
        if is_ours {
            rename(&write_beside(&text.path, text.before)?, &text.path)
        } else {
            Err(io::Error::other("somebody else changed it"))
        }
    };
    done.iter().filter(|text| restore(text).is_err()).map(|text| text.name).collect()
}

fn find_change<'a>(text: &'a NewText<'a>) -> Option<Late<'a>> {
    let late = |reason, found| Some(Late { name: text.name, reason, text: found });
    // A folder above can have become a link since.
    if paths::canonical(&text.path) != text.path {
        return late(Reason::Symlink, None);
    }
    match fs::read(&text.path) {
        Err(_) => late(Reason::FileMissing, None),
        Ok(bytes) if bytes == text.before.as_bytes() => None,
        Ok(bytes) => late(Reason::FileChanged, Some(String::from_utf8_lossy(&bytes).into_owned())),
    }
}

/// The new file is deleted unless it gets the name of the old one.
fn write_beside(path: &Path, text: &str) -> io::Result<TempPath> {
    let old = path.metadata()?;
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(START);
    let folder = path.parent().unwrap_or(path);
    let mut new = tempfile::Builder::new().prefix(&name).suffix(".tmp").tempfile_in(folder)?;
    new.write_all(text.as_bytes())?;
    keep_owner(new.path(), &old);
    fs::set_permissions(new.path(), old.permissions())?;
    sync(new.as_file())?;
    Ok(new.into_temp_path())
}

/// macOS only hands the text to the disk here, which keeps it in its cache. To
/// empty that takes milliseconds, so [`empty_cache`] does it once for all files,
/// as Git does.
/// <https://git-scm.com/docs/git-config#Documentation/git-config.txt-corefsyncMethod>
fn sync(file: &File) -> io::Result<()> {
    #[cfg(target_vendor = "apple")]
    let done = rustix::fs::fsync(file).map_err(io::Error::from);
    #[cfg(not(target_vendor = "apple"))]
    let done = file.sync_all();
    done.or_else(only_if_it_can)
}

/// Some disks, for example in a network, can't say when a file is safe.
fn only_if_it_can(error: io::Error) -> io::Result<()> {
    #[cfg(unix)]
    let can_not = Errno::from_io_error(&error).is_some_and(|error| {
        // Two of them are the same number on Linux, but not on macOS.
        [Errno::INVAL, Errno::NOTSUP, Errno::OPNOTSUPP, Errno::NOTTY, Errno::NOSYS].contains(&error)
    });
    #[cfg(not(unix))]
    let can_not = error.kind() == io::ErrorKind::Unsupported;
    if can_not { Ok(()) } else { Err(error) }
}

/// A project may lie on several disks.
#[cfg(target_vendor = "apple")]
fn empty_cache(folders: &BTreeSet<&Path>) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let mut disks = BTreeSet::new();
    for folder in folders {
        let folder = File::open(folder)?;
        if disks.insert(folder.metadata()?.dev()) {
            folder.sync_all().or_else(only_if_it_can)?;
        }
    }
    Ok(())
}

/// Other systems do it with each file.
#[cfg(not(target_vendor = "apple"))]
#[expect(clippy::unnecessary_wraps, reason = "it can fail on macOS")]
fn empty_cache(_: &BTreeSet<&Path>) -> io::Result<()> {
    Ok(())
}

/// The new names are in the folders.
#[cfg(unix)]
fn sync_folders(folders: &BTreeSet<&Path>) -> io::Result<()> {
    folders.par_iter().try_for_each(|folder| sync(&File::open(folder)?))
}

/// Windows has no such call. NTFS writes names to its own log.
#[cfg(not(unix))]
#[expect(clippy::unnecessary_wraps, reason = "it can fail elsewhere")]
fn sync_folders(_: &BTreeSet<&Path>) -> io::Result<()> {
    Ok(())
}

/// Those that are there: a new one comes later, and an empty one goes.
fn folders_of<'a>(changes: &'a Changes) -> BTreeSet<&'a Path> {
    let texts = changes.texts.iter().map(|text| &text.path);
    let files = changes.files.iter().map(|file| &file.path);
    let places = changes.places.iter().flat_map(|place| [&place.from, &place.to]);
    let folders = texts.chain(files).chain(places).filter_map(|path| path.parent());
    folders.filter(|folder| folder.is_dir()).collect()
}

/// Before the permissions, because a new owner takes some of them away. Only
/// root may give a file to somebody else, everybody else keeps it.
#[cfg(unix)]
fn keep_owner(new: &Path, old: &Metadata) {
    use std::os::unix::fs::{MetadataExt, chown};
    let differs = |of: fn(&Metadata) -> u32| {
        new.metadata().is_ok_and(|new| of(&new) != of(old)).then(|| of(old))
    };
    drop(chown(new, None, differs(MetadataExt::gid)));
    drop(chown(new, differs(MetadataExt::uid), None));
}

#[cfg(not(unix))]
fn keep_owner(_: &Path, _: &Metadata) {}

fn rename(new: &Path, path: &Path) -> io::Result<()> {
    let mut waits = WAITS.iter();
    loop {
        match fs::rename(new, path) {
            Err(error) if is_in_use(&error) => match waits.next() {
                Some(wait) => thread::sleep(Duration::from_millis(*wait)),
                None => return Err(error),
            },
            done => return done,
        }
    }
}

/// Access denied, a sharing violation, or a lock.
fn is_in_use(error: &io::Error) -> bool {
    cfg!(windows) && matches!(error.raw_os_error(), Some(5 | 32 | 33))
}

#[cfg(test)]
#[path = "../../../tasks/link.rs"]
mod link;

#[cfg(test)]
mod tests {
    use super::*;

    fn new_text<'a>(folder: &Path, name: &'a str) -> NewText<'a> {
        let path = paths::canonical(folder).join(name);
        NewText { name, path, before: "old", after: "new".to_owned() }
    }

    fn texts_only<const COUNT: usize>(texts: [NewText<'_>; COUNT]) -> Changes<'_> {
        Changes { texts: texts.into(), ..Changes::default() }
    }

    fn texts(folder: &Path) -> Vec<(String, String)> {
        let mut texts: Vec<_> = fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.path().is_file())
            .map(|entry| {
                let name = entry.file_name().into_string().unwrap();
                (name, fs::read_to_string(entry.path()).unwrap())
            })
            .collect();
        texts.sort();
        texts
    }

    fn pairs(texts: &[(&str, &str)]) -> Vec<(String, String)> {
        texts.iter().map(|(name, text)| ((*name).to_owned(), (*text).to_owned())).collect()
    }

    #[test]
    fn a_file_that_changed_keeps_all_files_as_they_were() {
        let folder = tempfile::tempdir().unwrap();
        for name in ["a", "b", "c"] {
            fs::write(folder.path().join(name), "old").unwrap();
        }
        let new = ["a", "b", "c"].map(|name| new_text(folder.path(), name));
        fs::write(folder.path().join("b"), "mine").unwrap();
        fs::remove_file(folder.path().join("c")).unwrap();

        let changes = texts_only(new);
        let late = make_all(&changes).unwrap();

        assert_eq!(late.len(), 2);
        assert_eq!((late[0].name, late[0].reason), ("b", Reason::FileChanged));
        assert_eq!((late[1].name, late[1].reason), ("c", Reason::FileMissing));
        assert_eq!(late[0].text.as_deref(), Some("mine"));
        assert_eq!(texts(folder.path()), pairs(&[("a", "old"), ("b", "mine")]));
    }

    #[test]
    fn what_was_replaced_already_is_changed_back() {
        let folder = tempfile::tempdir().unwrap();
        for name in ["a", "b"] {
            fs::write(folder.path().join(name), "new").unwrap();
        }
        let done = ["a", "b"].map(|name| new_text(folder.path(), name));
        fs::write(folder.path().join("b"), "mine").unwrap();

        assert_eq!(undo(&done), ["b"]);
        assert_eq!(texts(folder.path()), pairs(&[("a", "old"), ("b", "mine")]));
    }

    fn new_place<'a>(folder: &Path, name: &'a str, to: &str) -> NewPlace<'a> {
        let folder = paths::canonical(folder);
        let hash = Some(codemap_text::hash("old"));
        NewPlace { name, from: folder.join(name), to: folder.join(to), hash }
    }

    #[test]
    fn a_file_gets_its_new_text_and_its_new_place() {
        let folder = tempfile::tempdir().unwrap();
        fs::create_dir(folder.path().join("in")).unwrap();
        for name in ["a", "in/b"] {
            fs::write(folder.path().join(name), "old").unwrap();
        }
        let changes = Changes {
            texts: vec![new_text(folder.path(), "a")],
            places: vec![
                new_place(folder.path(), "a", "new/deep/a"),
                new_place(folder.path(), "in/b", "b"),
            ],
            emptied: vec![paths::canonical(folder.path()).join("in")],
            ..Changes::default()
        };
        assert!(make_all(&changes).unwrap().is_empty());
        assert_eq!(texts(folder.path()), pairs(&[("b", "old")]));
        assert_eq!(texts(&folder.path().join("new/deep")), pairs(&[("a", "new")]));
        assert!(!folder.path().join("in").exists());
    }

    #[test]
    fn a_place_that_is_taken_keeps_all_files_as_they_were() {
        let folder = tempfile::tempdir().unwrap();
        for (name, text) in [("a", "old"), ("b", "old"), ("c", "mine")] {
            fs::write(folder.path().join(name), text).unwrap();
        }
        let before = texts(folder.path());
        let changes = |to: &str| Changes {
            texts: vec![new_text(folder.path(), "a")],
            places: ["a", "b"].map(|name| new_place(folder.path(), name, to)).into(),
            ..Changes::default()
        };
        let taken = changes("c");
        let late = make_all(&taken).unwrap();
        assert_eq!((late.len(), late[0].reason), (2, Reason::NewPlaceTaken));
        assert_eq!(texts(folder.path()), before);
        // Both want the same free place, so only the second one meets the first.
        let same = changes("new/d");
        let late = make_all(&same).unwrap();
        assert_eq!((late[0].name, late[0].reason), ("b", Reason::NewPlaceTaken));
        assert_eq!(texts(folder.path()), before);
        assert!(!folder.path().join("new").exists());
    }

    #[test]
    fn a_new_file_comes_with_its_folders_or_not_at_all() {
        let folder = tempfile::tempdir().unwrap();
        let real = paths::canonical(folder.path());
        fs::write(real.join("a"), "old").unwrap();
        let file = |name: &'static str| NewFile { name, path: real.join(name), text: "it".into() };
        let changes = |name: &'static str, places| Changes {
            texts: vec![new_text(folder.path(), "a")],
            files: vec![file(name)],
            places,
            ..Changes::default()
        };
        let taken = changes("a", Vec::new());
        assert_eq!(make_all(&taken).unwrap()[0].reason, Reason::NewPlaceTaken);
        // The last step meets the new file, so everything goes back.
        let late = changes("in/deep/b", vec![new_place(folder.path(), "a", "in/deep/b")]);
        assert_eq!(make_all(&late).unwrap()[0].reason, Reason::NewPlaceTaken);
        assert_eq!(texts(folder.path()), pairs(&[("a", "old")]));
        assert!(!real.join("in").exists());

        assert!(make_all(&changes("in/deep/b", Vec::new())).unwrap().is_empty());
        assert_eq!(texts(&real.join("in/deep")), pairs(&[("b", "it")]));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |name: &str| real.join(name).metadata().unwrap().permissions().mode();
            assert_eq!(mode("in/deep/b"), mode("a"), "as any other new file");
        }
    }

    #[test]
    fn a_file_that_changed_does_not_get_a_new_place() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("a"), "mine").unwrap();
        let places = vec![new_place(folder.path(), "a", "b"), new_place(folder.path(), "c", "d")];
        let changes = Changes { places, ..Changes::default() };
        let late = make_all(&changes).unwrap();
        let reasons: Vec<_> = late.iter().map(|late| late.reason).collect();
        assert_eq!(reasons, [Reason::FileChanged, Reason::FileMissing]);
        assert_eq!(texts(folder.path()), pairs(&[("a", "mine")]));
    }

    #[test]
    fn a_folder_that_became_a_link_is_not_followed() {
        let folder = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let sub = folder.path().join("sub");
        fs::create_dir(&sub).unwrap();
        for folder in [sub.as_path(), outside.path()] {
            fs::write(folder.join("a"), "old").unwrap();
        }
        let new = [new_text(folder.path(), "sub/a")];
        fs::remove_dir_all(&sub).unwrap();
        link::link(outside.path(), &sub).unwrap();

        let changes = texts_only(new);
        let late = make_all(&changes).unwrap();

        assert_eq!(late[0].reason, Reason::Symlink);
        assert_eq!(texts(outside.path()), pairs(&[("a", "old")]));
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_nobody_may_write_to_stops_everything() {
        use std::os::unix::fs::PermissionsExt;
        let folder = tempfile::tempdir().unwrap();
        let sub = folder.path().join("sub");
        fs::create_dir(&sub).unwrap();
        fs::write(folder.path().join("a"), "old").unwrap();
        fs::write(sub.join("b"), "old").unwrap();
        fs::set_permissions(&sub, fs::Permissions::from_mode(0o555)).unwrap();

        let new = ["a", "sub/b"].map(|name| new_text(folder.path(), name));
        let failed = make_all(&texts_only(new)).map(|late| late.len());

        fs::set_permissions(&sub, fs::Permissions::from_mode(0o755)).unwrap();
        // Root may write everywhere.
        if let Err(problem) = failed {
            assert!(problem.to_string().contains("sub/b can't be written: "), "{problem}");
            assert_eq!(texts(folder.path()), pairs(&[("a", "old")]));
        }
    }

    #[test]
    fn a_file_that_is_only_for_reading_stays_one() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("a");
        fs::write(&path, "old").unwrap();
        let mut permissions = path.metadata().unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&path, permissions).unwrap();

        let replaced = make_all(&texts_only([new_text(folder.path(), "a")])).map(|late| late.len());

        // Windows refuses, as in the TypeScript version, and nothing is left behind.
        assert_eq!(replaced.ok(), (!cfg!(windows)).then_some(0));
        let text = if cfg!(windows) { "old" } else { "new" };
        assert_eq!(texts(folder.path()), pairs(&[("a", text)]));
        assert!(path.metadata().unwrap().permissions().readonly());
    }

    #[cfg(unix)]
    #[test]
    fn permissions_stay() {
        use std::os::unix::fs::PermissionsExt;
        let folder = tempfile::tempdir().unwrap();
        for (name, mode) in [("run", 0o755), ("read", 0o444), ("own", 0o600)] {
            let path = folder.path().join(name);
            fs::write(&path, "old").unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
            assert!(make_all(&texts_only([new_text(folder.path(), name)])).unwrap().is_empty());
            assert_eq!(fs::read_to_string(&path).unwrap(), "new");
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o7777, mode);
        }
    }
}
