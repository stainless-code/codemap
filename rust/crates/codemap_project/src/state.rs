//! The folder that holds everything that codemap writes.

use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use codemap_text::js;

use crate::{Refusal, paths};

pub const DATABASE: &str = "index.db";
pub(crate) const CONFIGS: [&str; 3] = ["config.ts", "config.js", "config.json"];

const IGNORED: &str = "# Managed by codemap — overwritten on next run.
# Generated artifacts only; user-authored config (config.*, recipes/) stays tracked.
index.db
index.db.new
index.db-shm
index.db-wal
index.lock
errors.log
audit-cache/
";

/// `given` is the option, or else the variable `CODEMAP_STATE_DIR`.
pub fn folder(root: &Path, given: Option<&str>) -> PathBuf {
    let given = given.map(js::trim).filter(|given| !given.is_empty());
    paths::resolve(root, given.unwrap_or(".codemap"))
}

/// Whether codemap writes this file of the project by itself. `path` counts from
/// `root`.
pub fn is_written_by_codemap(root: &Path, folder: &Path, path: &str) -> bool {
    let names =
        IGNORED.split_terminator('\n').filter(|line| !line.starts_with('#')).chain([".gitignore"]);
    let folder = paths::in_project(root, &folder.to_string_lossy());
    let path = format!("/{path}");
    names.into_iter().any(|name| {
        let own = if folder.is_empty() { format!("/{name}") } else { format!("/{folder}/{name}") };
        path.starts_with(&own) || path.contains(&format!("/.codemap/{name}"))
    })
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
