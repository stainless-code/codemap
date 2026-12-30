//! The files of a project as they are now: which there are, and their bytes.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::Path;
use std::string::FromUtf8Error;

use codemap_glob::Globs;
use codemap_project::{Config, Refusal, git, paths, state};
use codemap_text::js;
use rayon::prelude::*;

/// Every file that Git doesn't ignore, also a binary one, but none that codemap
/// wrote. In the order of `sort()` in JavaScript. `given` are taken instead.
pub fn list(config: &Config, given: Option<&[String]>) -> Result<Vec<String>, Refusal> {
    let all = Wanted::new(config, None);
    let mut files = match given {
        Some(given) => given.to_vec(),
        None => match git::list_files(&config.root, &[])? {
            Some(listed) => listed.into_iter().collect(),
            None => all.find(),
        },
    };
    files.retain(|path| all.has(path));
    files.par_sort_unstable_by(|a, b| js::compare(a, b));
    Ok(files)
}

/// Which files are searched.
pub(crate) struct Wanted<'a> {
    config: &'a Config,
    written: state::WrittenFiles,
    globs: Option<Globs>,
    /// A folder or a file, or `""` for all.
    place: String,
}

impl<'a> Wanted<'a> {
    pub(crate) fn new(config: &'a Config, in_path: Option<&str>) -> Self {
        let place = in_path.map_or_else(String::new, |path| paths::in_project(&config.root, path));
        let place = if place == "." { String::new() } else { place };
        let place = place.strip_suffix('/').unwrap_or(&place).to_owned();
        let pattern = if place.contains('/') { place.clone() } else { format!("**/{place}") };
        // A folder can also be called `[id]`.
        let is_pattern = place.contains(['*', '?', '[', '{'])
            && fs::symlink_metadata(config.root.join(&place)).is_err();
        Self {
            written: state::WrittenFiles::of(&config.root, &config.state_dir),
            globs: is_pattern.then(|| Globs::new(&[pattern], &[])),
            config,
            place,
        }
    }

    pub(crate) fn has(&self, path: &str) -> bool {
        if self.written.has(path) {
            return false;
        }
        match &self.globs {
            Some(globs) => globs.takes(path),
            None if self.place.is_empty() => true,
            None => path
                .strip_prefix(&*self.place)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/')),
        }
    }

    /// Without Git.
    pub(crate) fn find(&self) -> Vec<String> {
        below(self.config, &self.written, "")
    }
}

/// A folder that can't be read is listed itself.
fn below(config: &Config, written: &state::WrittenFiles, folder: &str) -> Vec<String> {
    let Ok(entries) = fs::read_dir(config.root.join(folder)) else {
        return vec![folder.to_owned()];
    };
    let entries: Vec<_> = entries.flatten().collect();
    entries
        .par_iter()
        .flat_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                return vec![format!("{folder}{name}")];
            }
            let path = format!("{folder}{name}/");
            if config.exclude_dir_names.contains(&name) || written.has(&path) {
                return Vec::new();
            }
            below(config, written, &path)
        })
        .collect()
}

/// A file with a zero byte in its head isn't text.
const HEAD: usize = 8_000;

/// Why a file can't be searched.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
    Binary,
    /// One that leads out of the project.
    Link,
    Missing,
    /// It would wait for somebody who writes to it.
    Pipe,
    /// One below the project.
    Repository,
    TooBig,
    Unreadable,
}

/// The bytes of a file go into `bytes`, which can be used again for the next one.
/// A file with more than `most` isn't read.
pub fn read(root: &Path, path: &str, most: u64, bytes: &mut Vec<u8>) -> Result<(), Problem> {
    bytes.clear();
    let path = root.join(path);
    let Ok(file) = open(&path) else { return Err(why_not_opened(root, &path)) };
    let found = file.metadata().map_err(|_| Problem::Unreadable)?;
    if !found.is_file() {
        return Err(why_not_opened(root, &path));
    }
    // No more than it had at first, because somebody may be writing to it.
    let length = if found.len() > most { HEAD as u64 } else { found.len() };
    bytes.reserve(usize::try_from(length).unwrap_or(0));
    file.take(length).read_to_end(bytes).map_err(|_| Problem::Unreadable)?;
    if bytes[..bytes.len().min(HEAD)].contains(&0) {
        return Err(Problem::Binary);
    }
    if found.len() > most { Err(Problem::TooBig) } else { Ok(()) }
}

/// The text of a file of the project. Nothing if it isn't there, or if its path
/// leads out of the project.
pub fn read_text(root: &Path, path: &str) -> Option<String> {
    let path = paths::canonical(&root.join(path));
    let is_inside = path.starts_with(paths::canonical(root)) && path.is_file();
    let bytes = is_inside.then(|| fs::read(path).ok()).flatten()?;
    let as_known = |error: FromUtf8Error| String::from_utf8_lossy(error.as_bytes()).into_owned();
    Some(String::from_utf8(bytes).unwrap_or_else(as_known))
}

/// Doesn't follow a link, and doesn't wait for somebody to write to a pipe.
#[cfg(unix)]
fn open(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;

    use rustix::fs::OFlags;

    let flags = OFlags::NONBLOCK | OFlags::NOFOLLOW;
    OpenOptions::new().read(true).custom_flags(flags.bits().cast_signed()).open(path)
}

#[cfg(not(unix))]
fn open(path: &Path) -> io::Result<File> {
    if fs::symlink_metadata(path)?.is_symlink() {
        return Err(io::ErrorKind::Other.into());
    }
    OpenOptions::new().read(true).open(path)
}

fn why_not_opened(root: &Path, path: &Path) -> Problem {
    let (Ok(own), Ok(found)) = (fs::symlink_metadata(path), fs::metadata(path)) else {
        return if fs::exists(path).is_ok() { Problem::Missing } else { Problem::Unreadable };
    };
    let is_link = own.is_symlink();
    if is_link && !paths::canonical(path).starts_with(paths::canonical(root)) {
        return Problem::Link;
    }
    if !found.is_file() && !found.is_dir() {
        return Problem::Pipe;
    }
    if is_link {
        // It is searched where it is.
        return Problem::Missing;
    }
    if found.is_dir() && fs::read_dir(path).is_ok() {
        return Problem::Repository;
    }
    Problem::Unreadable
}
