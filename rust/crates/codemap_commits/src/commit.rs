//! The files of a commit, written into a folder without touching the
//! repository or its index.

use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use codemap_project::{Refusal, git, git::LocalHistory};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::git::{Answer, Given, cannot_start, missing_files_message, records, run};

/// A checkout would let git-lfs download files that an index never reads.
/// `lfs.skipSmudge` leaves the pointers of a real git-lfs as they are, `cat`
/// stands in for one that is missing. `filter.lfs.process` can't be emptied,
/// because Git fails then.
const CHECKOUT_OPTIONS: [&str; 8] = [
    "-c",
    "lfs.skipSmudge=true",
    "-c",
    "filter.lfs.smudge=cat",
    "-c",
    "filter.lfs.clean=cat",
    "-c",
    "core.longpaths=true",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileKind {
    File,
    Link,
    /// Another repository, as a submodule.
    Repository,
}

#[derive(Debug, PartialEq, Eq)]
pub struct CommitFile {
    /// From the top of the repository.
    pub path: String,
    pub kind: FileKind,
    /// As `git ls-tree -z` wrote it. Git gets it back byte by byte, because a
    /// name can hold any of them.
    record: Vec<u8>,
}

#[derive(Debug)]
pub struct Commit {
    pub top: PathBuf,
    pub sha: String,
    pub files: Vec<CommitFile>,
}

impl CommitFile {
    fn name(&self) -> &[u8] {
        let tab = self.record.iter().position(|byte| *byte == b'\t');
        tab.map_or(&[], |tab| &self.record[tab + 1..])
    }
}

impl Commit {
    pub fn read(top: &Path, sha: &str) -> Result<Self, Refusal> {
        let answer = run(top, &["ls-tree", "-r", "-z", "--full-tree", sha], Given::default())
            .map_err(|error| cannot_start(&error))?;
        if !answer.is_success {
            return Err(failure(sha, "ls-tree", &answer));
        }
        let files = records(&answer.stdout)
            .map(|record| {
                let mut file = CommitFile {
                    path: String::new(),
                    kind: match record.get(..6) {
                        Some(b"120000") => FileKind::Link,
                        Some(b"160000") => FileKind::Repository,
                        _ => FileKind::File,
                    },
                    record: record.to_owned(),
                };
                file.path = String::from_utf8_lossy(file.name()).into_owned();
                file
            })
            .collect();
        Ok(Self { top: top.to_owned(), sha: sha.to_owned(), files })
    }

    /// The files below a folder, with their paths from there.
    pub fn below<'a>(&'a self, folder: &str) -> Vec<(&'a str, &'a CommitFile)> {
        let inside = |path: &'a str| {
            if folder.is_empty() {
                Some(path)
            } else {
                path.strip_prefix(folder)?.strip_prefix('/')
            }
        };
        self.files.iter().filter_map(|file| Some((inside(&file.path)?, file))).collect()
    }

    /// Writes files of this commit into a folder. Gives back those that the
    /// system doesn't allow to write.
    pub fn write<'a>(
        &self,
        files: &[&'a CommitFile],
        folder: &Path,
    ) -> Result<Vec<&'a CommitFile>, Refusal> {
        if files.is_empty() {
            return Ok(Vec::new());
        }
        let index = beside(folder, ".index");
        let written = self.write_with(&index, files, folder);
        for left in [beside(&index, ".lock"), index] {
            // It can be missing, and a later run tidies up what stays.
            drop(fs::remove_file(left));
        }
        written
    }

    fn write_with<'a>(
        &self,
        index: &Path,
        files: &[&'a CommitFile],
        folder: &Path,
    ) -> Result<Vec<&'a CommitFile>, Refusal> {
        let ask = |args: &[OsString], input: &[u8]| {
            run(&self.top, args, Given { index: Some(index), input })
                .map_err(|error| cannot_start(&error))
        };
        let words = |args: &[&str]| args.iter().map(OsString::from).collect::<Vec<_>>();
        let mut prefix = OsString::from("--prefix=");
        prefix.push(folder);
        prefix.push("/");
        let check_out = |files: &[&CommitFile]| {
            let mut args = words(&CHECKOUT_OPTIONS);
            args.extend(words(&["checkout-index", "-f", "-z", "--stdin"]));
            args.push(prefix.clone());
            ask(&args, &lines(files.iter().map(|file| file.name())))
        };

        let attributes = self
            .files
            .iter()
            .filter(|file| file.path == ".gitattributes" || file.path.ends_with("/.gitattributes"));
        let listed = attributes.chain(files.iter().copied()).map(|file| &*file.record);
        let answer = ask(&words(&["update-index", "-z", "--index-info"]), &lines(listed))?;
        if !answer.is_success {
            return Err(failure(&self.sha, "update-index", &answer));
        }
        if git::local_history(&self.top) != LocalHistory::Contents {
            // A checkout would download the missing files one by one, a diff
            // downloads them all at once.
            let tree = ask(&words(&["hash-object", "-t", "tree", "--stdin"]), b"")?.text();
            let args = ["diff-index", "--cached", "--shortstat", tree.trim_ascii()];
            let download = ask(&words(&args), b"")?;
            if !download.is_success {
                return Err(failure(&self.sha, "diff-index", &download));
            }
        }

        let mut checkout = check_out(files)?;
        if checkout.is_success {
            return Ok(Vec::new());
        }
        let missing: Vec<_> = files
            .iter()
            .copied()
            .filter(|file| fs::symlink_metadata(folder.join(&file.path)).is_err())
            .collect();
        let paths: Vec<&str> = missing.iter().map(|file| &*file.path).collect();
        let forbidden: FxHashSet<&str> = write_empty_files(folder, &paths)
            .map_err(|error| Refusal(error.to_string()))?
            .into_iter()
            .collect();
        let (forbidden, allowed): (Vec<_>, Vec<_>) =
            missing.into_iter().partition(|file| forbidden.contains(&*file.path));
        if !forbidden.is_empty() {
            checkout = check_out(&allowed)?;
        }
        if checkout.is_success {
            Ok(forbidden)
        } else {
            Err(failure(&self.sha, "checkout-index", &checkout))
        }
    }
}

fn lines<'a>(records: impl Iterator<Item = &'a [u8]>) -> Vec<u8> {
    records.flat_map(|record| record.iter().copied().chain([0])).collect()
}

fn failure(sha: &str, stage: &str, answer: &Answer) -> Refusal {
    let short = sha.get(..10).unwrap_or(sha);
    Refusal(missing_files_message(short, &answer.stderr).unwrap_or_else(|| {
        let reason = match &*answer.stderr {
            "" => String::new(),
            reason => format!(" ({reason})"),
        };
        format!("git {stage} failed for sha {sha}{reason}.")
    }))
}

pub(crate) fn beside(path: &Path, ending: &str) -> PathBuf {
    let mut name = OsString::from(path);
    name.push(ending);
    name.into()
}

/// Makes folders below a root, never through a link: on a disk that ignores
/// case, a link and a folder of a commit can have one name.
#[derive(Default)]
pub(crate) struct FolderMaker {
    known: FxHashMap<String, bool>,
}

impl FolderMaker {
    /// Whether the folder of this file is there now.
    pub(crate) fn make_for(&mut self, root: &Path, path: &str) -> io::Result<bool> {
        let Some((folder, _)) = path.rsplit_once('/') else { return Ok(true) };
        if let Some(is_folder) = self.known.get(folder) {
            return Ok(*is_folder);
        }
        let is_folder = self.make_for(root, folder)? && make_folder(&root.join(folder))?;
        self.known.insert(folder.to_owned(), is_folder);
        Ok(is_folder)
    }
}

fn make_folder(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(found) => Ok(found.is_dir()),
        Err(error) if error.kind() == ErrorKind::NotFound => fs::create_dir(path).map(|()| true),
        Err(error) => Err(error),
    }
}

/// Gives back those that the system doesn't allow to write. What is there
/// already stays as it is.
pub(crate) fn write_empty_files<'a>(root: &Path, paths: &[&'a str]) -> io::Result<Vec<&'a str>> {
    let mut folders = FolderMaker::default();
    let mut forbidden = Vec::new();
    for path in paths {
        let written = folders.make_for(root, path).and_then(|is_folder| {
            if is_folder {
                OpenOptions::new().write(true).create_new(true).open(root.join(path))?;
            }
            Ok(())
        });
        match written {
            Err(error) if is_forbidden(&error) => forbidden.push(*path),
            Err(error) if error.kind() != ErrorKind::AlreadyExists => return Err(error),
            _ => {}
        }
    }
    Ok(forbidden)
}

fn is_forbidden(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem)
}
