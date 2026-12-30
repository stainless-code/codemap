//! Replaces the text of files: all of them or none.
//!
//! Each new text is written beside its file and then takes its name, so nobody
//! ever sees half of one, also not after a run that was killed. It is on the
//! disk before it gets the name, so a power cut leaves the old or the new text.

#[cfg(unix)]
use std::collections::BTreeSet;
use std::fs::{self, File, Metadata};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

use codemap_project::paths;
use rayon::prelude::*;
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
pub(crate) fn replace_all<'a>(texts: &'a [NewText<'a>]) -> Result<Vec<Late<'a>>, Problem> {
    // At once, because the disk takes milliseconds to confirm each file.
    let written: Vec<_> =
        texts.par_iter().map(|text| write_beside(&text.path, &text.after)).collect();
    let late: Vec<_> = texts.iter().filter_map(find_change).collect();
    if !late.is_empty() || texts.is_empty() {
        return Ok(late);
    }
    let written = texts
        .iter()
        .zip(written)
        .map(|(text, written)| written.map_err(|error| not_written(text.name, &error)))
        .collect::<Result<Vec<_>, _>>()?;
    empty_cache(texts).map_err(|error| not_written(texts[0].name, &error))?;
    let done = rename_all(texts, &written);
    // If this fails, the files are still whole, with the old or the new text.
    drop(sync_folders(texts).and_then(|()| empty_cache(texts)));
    done
}

fn rename_all<'a>(
    texts: &'a [NewText<'a>],
    written: &[TempPath],
) -> Result<Vec<Late<'a>>, Problem> {
    for (index, (text, written)) in texts.iter().zip(written).enumerate() {
        // Again, because the files before this one took their time.
        let done = match find_change(text) {
            Some(late) => Err(Stop::Late(late)),
            None => rename(written, &text.path).map_err(Stop::Failed),
        };
        let Err(stop) = done else { continue };
        let kept = undo(&texts[..index]);
        let problem = match stop {
            Stop::Late(late) if kept.is_empty() => return Ok(vec![late]),
            Stop::Late(late) => format!("{}: {}", late.name, late.reason.text()),
            Stop::Failed(error) if kept.is_empty() => return Err(not_written(text.name, &error)),
            Stop::Failed(error) => format!("{}: {error}", text.name),
        };
        return Err(Problem::Refused(format!(
            "codemap apply: stopped at {problem}. These files are changed already and could not be changed back: {}.",
            kept.join(", ")
        )));
    }
    Ok(Vec::new())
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
fn empty_cache(texts: &[NewText]) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let mut disks = BTreeSet::new();
    for folder in folders_of(texts) {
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
fn empty_cache(_: &[NewText]) -> io::Result<()> {
    Ok(())
}

/// The new names are in the folders.
#[cfg(unix)]
fn sync_folders(texts: &[NewText]) -> io::Result<()> {
    folders_of(texts).par_iter().try_for_each(|folder| sync(&File::open(folder)?))
}

/// Windows has no such call. NTFS writes names to its own log.
#[cfg(not(unix))]
#[expect(clippy::unnecessary_wraps, reason = "it can fail elsewhere")]
fn sync_folders(_: &[NewText]) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn folders_of<'a>(texts: &'a [NewText]) -> BTreeSet<&'a Path> {
    texts.iter().filter_map(|text| text.path.parent()).collect()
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

        let late = replace_all(&new).unwrap();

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

        let late = replace_all(&new).unwrap();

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
        let failed = replace_all(&new).map(|late| late.len());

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

        let replaced = replace_all(&[new_text(folder.path(), "a")]).map(|late| late.len());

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
            assert!(replace_all(&[new_text(folder.path(), name)]).unwrap().is_empty());
            assert_eq!(fs::read_to_string(&path).unwrap(), "new");
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o7777, mode);
        }
    }
}
