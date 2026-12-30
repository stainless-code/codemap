use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use codemap_project::Refusal;

/// What a file holds from now on. Without content it is deleted, together with
/// the folders that are empty then.
#[derive(Debug)]
pub struct Change {
    pub(crate) file: PathBuf,
    pub(crate) content: Option<String>,
}

pub(crate) fn read(file: &Path) -> Result<String, Refusal> {
    let bytes = fs::read(file).map_err(|error| failed(&error, file))?;
    String::from_utf8(bytes).map_err(|_| Refusal("the file isn't UTF-8".to_owned()))
}

pub(crate) fn read_if_there(file: &Path) -> Result<Option<String>, Refusal> {
    if file.exists() { read(file).map(Some) } else { Ok(None) }
}

/// Puts back what was there if one of the changes fails.
pub(crate) fn write_all_or_nothing(boundary: &Path, changes: &[Change]) -> Result<(), Refusal> {
    let before: Vec<_> = changes.iter().map(|change| fs::read(&change.file).ok()).collect();
    let written = changes.iter().try_for_each(|Change { file, content }| {
        write_or_delete(boundary, file, content.as_ref().map(String::as_bytes))
    });
    if written.is_err() {
        for (Change { file, .. }, content) in changes.iter().zip(&before) {
            write_or_delete(boundary, file, content.as_deref())?;
        }
    }
    written
}

fn write_or_delete(boundary: &Path, file: &Path, content: Option<&[u8]>) -> Result<(), Refusal> {
    let Some(content) = content else {
        return match fs::remove_file(file) {
            Err(error) if !is_missing(&error) => Err(failed(&error, file)),
            _ => remove_empty_folders(boundary, file),
        };
    };
    let folder = file.parent().unwrap_or(boundary);
    fs::create_dir_all(folder).map_err(|error| failed(&error, folder))?;
    fs::write(file, content).map_err(|error| failed(&error, file))
}

fn remove_empty_folders(boundary: &Path, file: &Path) -> Result<(), Refusal> {
    for folder in file.ancestors().skip(1) {
        if folder == boundary || !folder.starts_with(boundary) {
            break;
        }
        match fs::symlink_metadata(folder) {
            Err(_) => continue,
            Ok(found) if !found.is_dir() => break,
            Ok(_) => {}
        }
        let is_empty = fs::read_dir(folder).is_ok_and(|mut entries| entries.next().is_none());
        if !is_empty {
            break;
        }
        fs::remove_dir(folder).map_err(|error| failed(&error, folder))?;
    }
    Ok(())
}

fn is_missing(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

fn failed(error: &io::Error, path: &Path) -> Refusal {
    let reason = match error.kind() {
        ErrorKind::PermissionDenied => "EACCES: permission denied".to_owned(),
        ErrorKind::ReadOnlyFilesystem => "EROFS: read-only file system".to_owned(),
        ErrorKind::IsADirectory => "EISDIR: it is a folder".to_owned(),
        _ => error.to_string(),
    };
    Refusal(format!("{reason}, {}", path.display()))
}
