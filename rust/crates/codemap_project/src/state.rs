//! The folder that holds everything that codemap writes.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU64, Ordering};

use codemap_text::js;

use crate::{Refusal, git, paths};

pub const DATABASE: &str = "index.db";
/// What the last look depended on.
pub const SEEN: &str = "index.db.seen";
const DEFAULT: &str = ".codemap";
pub const CONFIGS: [&str; 3] = ["config.ts", "config.js", "config.json"];

const IGNORED: &str = "# Managed by codemap — overwritten on next run.
# Generated artifacts only; user-authored config (config.*, recipes/) stays tracked.
index.db
index.db.codemap-new*
index.db-shm
index.db-wal
index.db.seen
index.lock
errors.log
audit-cache/
";

/// `given` is the option, or else the variable `CODEMAP_STATE_DIR`.
pub fn folder(root: &Path, given: Option<&str>) -> PathBuf {
    let given = given.map(js::trim).filter(|given| !given.is_empty());
    paths::resolve(root, given.unwrap_or(DEFAULT))
}

/// Knows the files that codemap writes by itself, in the state folder of the
/// project and in those of projects below it.
#[derive(Debug)]
pub struct WrittenFiles {
    /// With a slash at the end, `""` for the project itself.
    here: String,
}

impl WrittenFiles {
    pub fn of(root: &Path, folder: &Path) -> Self {
        let folder = paths::in_project(root, &folder.to_string_lossy());
        Self { here: if folder.is_empty() { folder } else { format!("{folder}/") } }
    }

    /// `path` counts from the root, and a folder ends with `/`.
    pub fn has(&self, path: &str) -> bool {
        path.strip_prefix(&*self.here).is_some_and(is_written) || is_in_default_folder(path)
    }
}

/// `path` counts from the state folder. A name that only begins like ours, such as
/// `index.db.ts`, is somebody else's.
fn is_written(path: &str) -> bool {
    let name = path.split('/').next().unwrap_or(path);
    let is_file = name.len() == path.len();
    written().any(|own| {
        if let Some(folder) = own.strip_suffix('/') {
            return name == folder;
        }
        let rest = match own.strip_suffix('*') {
            Some(start) => return is_file && name.starts_with(start),
            None => name.strip_prefix(own),
        };
        // See `unfinished`.
        let is_next = |rest: &str| {
            let number = rest.strip_prefix('.').and_then(|rest| rest.strip_suffix(".next"));
            number.is_some_and(|number| number.parse::<u32>().is_ok())
        };
        is_file && rest.is_some_and(|rest| rest.is_empty() || is_next(rest))
    })
}

fn written() -> impl Iterator<Item = &'static str> {
    IGNORED
        .split_terminator('\n')
        .filter(|line| !line.starts_with('#'))
        .chain([".gitignore", "index.db-journal"])
}

fn is_in_default_folder(path: &str) -> bool {
    path.match_indices(".codemap/").any(|(at, folder)| {
        let is_whole_name = at == 0 || path[..at].ends_with('/');
        is_whole_name && is_written(&path[at + folder.len()..])
    })
}

/// The names in the state folder that somebody else wrote. The times of that
/// folder say nothing, because codemap writes there all the time.
pub fn names_of_others(root: &Path, folder: &Path) -> Vec<String> {
    let written = WrittenFiles::of(root, folder);
    let start = paths::in_project(root, &folder.to_string_lossy());
    let mut names = Vec::new();
    for entry in codemap_disk::read_dir(folder).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !written.has(&format!("{start}/{name}")) {
            names.push(format!("{name} {:?}", entry.file_type().ok()));
        }
    }
    names.sort_unstable();
    names
}

/// A new name for a file that is there only for a moment. Git ignores it.
pub fn passing_file(folder: &Path) -> PathBuf {
    static LAST: AtomicU64 = AtomicU64::new(0);
    let number = LAST.fetch_add(1, Ordering::Relaxed);
    folder.join(format!("{DATABASE}.codemap-new.{}.{number}", process::id()))
}

/// Whether the path itself is a link, wherever that leads.
pub fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|found| found.is_symlink())
}

/// Creates the folder, with a `.gitignore` for all that isn't written by hand.
pub fn prepare(folder: &Path) -> Result<(), Refusal> {
    let file = folder.join(".gitignore");
    if !is_link(&file) && fs::read_to_string(&file).is_ok_and(|text| text == IGNORED) {
        return Ok(());
    }
    fs::create_dir_all(folder)
        .and_then(|()| write_own(&file, IGNORED))
        .map_err(|error| cannot_write(folder, &error))
}

/// As [`prepare`], for a server or a watcher: the project may have been deleted since
/// it began, and then nothing is made.
///
/// Nobody else makes the state folder. A run that goes on for a moment would bring a
/// deleted worktree back, as a folder with nothing but `.codemap`.
pub fn prepare_in(root: &Path, folder: &Path) -> Result<(), Refusal> {
    if !root.is_dir() {
        let root = root.display();
        return Err(Refusal(format!("codemap: the project folder {root} is gone.")));
    }
    prepare(folder)
}

/// Deletes what codemap has written by itself, and the folder if nothing else is in
/// it. What somebody wrote by hand stays. It ends as soon as `goes_on` says no. Gives
/// whether the folder went.
pub fn remove_written(folder: &Path, goes_on: &dyn Fn() -> bool) -> bool {
    if is_link(folder) {
        return false;
    }
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_own = written().any(|own| match own.strip_suffix('*') {
            Some(start) => name.starts_with(start),
            None => own.trim_end_matches('/') == name,
        });
        if is_own && goes_on() {
            let is_folder = entry.file_type().is_ok_and(|kind| kind.is_dir());
            let path = entry.path();
            drop(if is_folder { fs::remove_dir_all(path) } else { fs::remove_file(path) });
        }
    }
    goes_on() && fs::remove_dir(folder).is_ok()
}

/// Refuses a state folder that a repository leads somewhere else. Whoever makes
/// such a link for this computer alone may do that.
pub fn check_folder(folder: &Path) -> Result<(), Refusal> {
    let (Some(parent), Some(name)) = (folder.parent(), folder.file_name()) else { return Ok(()) };
    let is_tracked = || {
        git::ask(parent, &["ls-files", "--", &name.to_string_lossy()])
            .is_some_and(|tracked| !tracked.is_empty())
    };
    if !is_link(folder) || !is_tracked() {
        return Ok(());
    }
    Err(Refusal(format!(
        "codemap: {} is a link that Git tracks, so the repository could lead codemap to any folder. Remove the link, or choose a folder with `--state-dir`.",
        folder.display()
    )))
}

/// Writes a file that codemap manages, all of it or nothing. If somebody has put
/// a link there, a file takes its place, and what the link leads to stays as it
/// is.
pub fn write_own(file: &Path, content: &str) -> io::Result<()> {
    let next = unfinished(file, process::id());
    // From a run with this number that was killed.
    drop(fs::remove_file(&next));
    let written = File::create_new(&next)
        .and_then(|mut next| next.write_all(content.as_bytes()))
        .and_then(|()| fs::rename(&next, file));
    if written.is_err() {
        // Windows refuses to replace a file that somebody is reading.
        drop(fs::remove_file(&next));
    }
    written
}

/// Where the program with this number writes before the file takes its place. It
/// is left over if the program is killed in between.
pub fn unfinished(file: &Path, pid: u32) -> PathBuf {
    let mut next = file.as_os_str().to_owned();
    next.push(format!(".{pid}.next"));
    next.into()
}

/// As [`write_own`], for a file that grows.
pub fn append_own(file: &Path, content: &str) -> io::Result<()> {
    remove_link(file)?;
    OpenOptions::new().create(true).append(true).open(file)?.write_all(content.as_bytes())
}

/// Creates a folder that codemap manages in the state folder, and removes a link that
/// is there.
pub fn create_own_folder(folder: &Path) -> io::Result<()> {
    remove_link(folder)?;
    match fs::create_dir(folder) {
        Err(error) if error.kind() == ErrorKind::AlreadyExists && folder.is_dir() => Ok(()),
        created => created,
    }
}

/// Not what it leads to.
pub fn remove_link(path: &Path) -> io::Result<()> {
    if is_link(path) { fs::remove_file(path) } else { Ok(()) }
}

pub fn cannot_write(folder: &Path, error: &io::Error) -> Refusal {
    let folder = folder.display();
    Refusal(match error.kind() {
        ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => format!(
            "codemap can't write to {folder}. Make this folder writable, or choose another one with `--state-dir <folder>`."
        ),
        _ => format!("codemap can't write to {folder}: {error}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_folder_is_below_the_project_or_where_somebody_wants_it() {
        let root = Path::new("/project");
        for (given, expected) in [
            (None, "/project/.codemap"),
            (Some(""), "/project/.codemap"),
            (Some("  "), "/project/.codemap"),
            (Some(" .cm "), "/project/.cm"),
            (Some("build/codemap"), "/project/build/codemap"),
            (Some("/var/cache/codemap"), "/var/cache/codemap"),
        ] {
            assert_eq!(folder(root, given), Path::new(expected), "{given:?}");
        }
    }

    #[test]
    fn git_ignores_what_codemap_writes_whatever_was_there() {
        let project = tempfile::tempdir().unwrap();
        let folder = project.path().join("state/.codemap");
        let file = folder.join(".gitignore");
        prepare(&folder).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), IGNORED);
        for other in ["mine\n", "# old codemap-managed file\nindex.db\n"] {
            fs::write(&file, other).unwrap();
            prepare(&folder).unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), IGNORED);
        }
        let written = fs::metadata(&file).unwrap().modified().unwrap();
        prepare(&folder).unwrap();
        assert_eq!(fs::metadata(&file).unwrap().modified().unwrap(), written);
    }

    #[test]
    fn says_what_to_do_when_the_folder_cannot_be_written_to() {
        for kind in [ErrorKind::PermissionDenied, ErrorKind::ReadOnlyFilesystem] {
            let Refusal(reason) = cannot_write(Path::new("state"), &kind.into());
            assert!(reason.contains("choose another one with `--state-dir <folder>`"), "{reason}");
        }
    }
}
