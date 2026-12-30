//! Refuses a path that was never there. "No test" would be a wrong answer that
//! looks right.

use std::slice;

use codemap_project::git;
use codemap_text::did_you_mean;
use rusqlite::Connection;

use super::gone::GoneFiles;
use super::{AffectedProject, TestFilter, test_reads};
use crate::Problem;
use crate::sql::{has_rows, rows};

const IN_INDEX: &str =
    "SELECT 1 FROM files WHERE path = ?1 OR substr(path, 1, length(?1) + 1) = ?1 || '/'";

/// A file that is gone is known: to Git, to who still imports it, or to
/// `testReads`.
pub(super) fn refuse_unknown(
    db: &Connection,
    project: &AffectedProject,
    changed: &[String],
    gone: &GoneFiles,
) -> Result<(), Problem> {
    let AffectedProject { root, test_reads, .. } = *project;
    for path in changed {
        let is_known = root.join(path).symlink_metadata().is_ok()
            || gone.importers.contains_key(path)
            || has_rows(db, IN_INDEX, [path])?
            || test_reads::assess(root, test_reads, slice::from_ref(path), &TestFilter::default())
                .has_any
            || git::may_know(root, path);
        if !is_known {
            let hint = hint(db, path)?;
            return Err(Problem::Refused(format!(
                "codemap affected: there is no file `{path}`. It isn't on the disk or in the index, and Git doesn't know it.{hint}"
            )));
        }
    }
    Ok(())
}

fn name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Files with the same name in other folders, or else those with a similar path.
fn hint(db: &Connection, path: &str) -> rusqlite::Result<String> {
    let files: Vec<String> = rows(db, "SELECT path FROM files", [], |row| row.get(0))?;
    let same_name: Vec<&str> =
        files.iter().filter(|file| name(file) == name(path)).map(String::as_str).collect();
    Ok(match same_name[..] {
        [] => did_you_mean(path, &files.iter().map(String::as_str).collect::<Vec<_>>()),
        [one] => format!(" Did you mean `{one}`?"),
        [one, other, ..] => format!(" Did you mean `{one}` or `{other}`?"),
    })
}
