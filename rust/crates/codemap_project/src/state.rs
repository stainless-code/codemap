//! The folder that holds everything that codemap writes.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use codemap_text::js;

use crate::{Refusal, paths};

pub const DATABASE: &str = "index.db";
const DEFAULT: &str = ".codemap";
pub const CONFIGS: [&str; 3] = ["config.ts", "config.js", "config.json"];

const IGNORED: &str = "# Managed by codemap — overwritten on next run.
# Generated artifacts only; user-authored config (config.*, recipes/) stays tracked.
index.db
index.db.codemap-new*
index.db-shm
index.db-wal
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
    here: Vec<String>,
}

impl WrittenFiles {
    pub fn of(root: &Path, folder: &Path) -> Self {
        let folder = paths::in_project(root, &folder.to_string_lossy());
        let start = if folder.is_empty() { folder } else { format!("{folder}/") };
        Self { here: written().map(|name| format!("{start}{name}")).collect() }
    }

    /// `path` counts from the root, and a folder ends with `/`.
    pub fn has(&self, path: &str) -> bool {
        self.here.iter().any(|own| path.starts_with(own)) || is_in_default_folder(path)
    }
}

fn written() -> impl Iterator<Item = &'static str> {
    IGNORED.split_terminator('\n').filter(|line| !line.starts_with('#')).chain([".gitignore"])
}

fn is_in_default_folder(path: &str) -> bool {
    path.match_indices(".codemap/").any(|(at, folder)| {
        let is_whole_name = at == 0 || path[..at].ends_with('/');
        let name = &path[at + folder.len()..];
        is_whole_name && written().any(|own| name.starts_with(own))
    })
}

/// Whether the path itself is a link, wherever that leads.
pub fn is_link(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|found| found.is_symlink())
}

/// Creates the folder, with a `.gitignore` for all that isn't written by hand.
pub fn prepare(folder: &Path) -> Result<(), Refusal> {
    let file = folder.join(".gitignore");
    if fs::read_to_string(&file).is_ok_and(|text| text == IGNORED) {
        return Ok(());
    }
    fs::create_dir_all(folder)
        .and_then(|()| fs::write(file, IGNORED))
        .map_err(|error| cannot_write(folder, &error))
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

/// What codemap writes itself, for an answer about changed files.
#[derive(Debug)]
pub struct OwnFiles {
    /// In the state folder of the project.
    here: Vec<String>,
    /// In the usual state folder of a project below.
    below: Vec<String>,
}

impl OwnFiles {
    pub fn new(root: &Path, state_dir: &Path) -> Self {
        let folder = paths::in_project(root, &state_dir.to_string_lossy());
        let names: Vec<&str> = IGNORED.split('\n').filter(|line| !line.starts_with('#')).collect();
        let names = || names.iter().copied().filter(|name| !name.is_empty()).chain([".gitignore"]);
        let slash = if folder.is_empty() { "" } else { "/" };
        Self {
            here: names().map(|name| format!("{folder}{slash}{name}")).collect(),
            below: names().map(|name| format!("/{DEFAULT}/{name}")).collect(),
        }
    }

    /// `path` is relative to the project.
    pub fn has(&self, path: &str) -> bool {
        self.here.iter().any(|own| path.starts_with(own.as_str()))
            || self
                .below
                .iter()
                .any(|own| path.contains(own.as_str()) || path.starts_with(&own[1..]))
    }
}
