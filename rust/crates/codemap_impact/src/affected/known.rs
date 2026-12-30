//! Looks for paths that were never there. "No test" would be a wrong answer that
//! looks right.

use codemap_project::git::{self, Past};
use codemap_text::did_you_mean;
use rusqlite::Connection;

use super::AffectedProject;
use super::gone::GoneFiles;
use super::test_reads::Readers;
use crate::Problem;
use crate::sql::{has_rows, rows};

/// `/` and `0` are neighbours, so the last part is all that is in a folder.
const IN_INDEX: &str =
    "SELECT 1 FROM files WHERE path = ?1 OR path > ?1 || '/' AND path < ?1 || '0'";

/// A file that is gone is known: to Git, to who still imports it, or to
/// `testReads`. Where nobody can tell, this gives a warning.
pub(super) fn check(
    db: &Connection,
    project: &AffectedProject,
    changed: &[String],
    gone: &GoneFiles,
) -> Result<Option<String>, Problem> {
    let AffectedProject { root, test_reads, .. } = *project;
    let readers = Readers::of(root, test_reads);
    let mut open = Vec::new();
    for path in changed {
        let is_known = root.join(path).symlink_metadata().is_ok()
            || gone.importers.contains_key(path)
            || has_rows(db, IN_INDEX, [path])?
            || readers.read(path);
        if !is_known {
            open.push(path.as_str());
        }
    }
    let mut unclear = Vec::new();
    for (path, past) in open.iter().zip(git::pasts_of(root, &open)) {
        match past {
            Past::Known => {}
            Past::Unclear => unclear.push(path),
            Past::Unknown => {
                return Err(Problem::Refused(format!(
                    "codemap affected: there is no file `{path}`. It isn't on the disk or in the index, and Git doesn't know it.{}",
                    hint(db, path)?
                )));
            }
        }
    }
    let Some(first) = unclear.first() else { return Ok(None) };
    let more = match unclear.len() - 1 {
        0 => String::new(),
        more => format!(" ({more} more like it)"),
    };
    Ok(Some(format!(
        "codemap affected: there is no file `{first}`{more}, and nobody can tell whether there was one. Unless it was deleted, check the path.{}",
        hint(db, first)?
    )))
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
