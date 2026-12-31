//! Files that a ranking by coverage can't rank, because no test run measured them.
//! They would look tested otherwise.

use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;

use super::{first_files, has_rows};
use crate::Question;

const FILES: &str = "
    SELECT h.file_path
    FROM file_churn h
    JOIN (
      SELECT file_path, max(complexity) AS complexity FROM symbols
      WHERE complexity IS NOT NULL GROUP BY file_path
    ) x ON x.file_path = h.file_path
    WHERE h.file_path NOT IN (SELECT file_path FROM coverage)
      AND h.file_path NOT IN (SELECT path FROM test_files)
      AND substr(h.file_path, 1, length(?1)) = ?1
    ORDER BY h.weighted_commits * x.complexity DESC, h.file_path";

pub(super) fn find(question: &Question, db: &Connection) -> rusqlite::Result<Option<String>> {
    if question.bundled_id() != "files-by-untested-churn"
        || !has_rows(db, "SELECT 1 FROM coverage")?
    {
        return Ok(None);
    }
    let files: Vec<String> = db
        .prepare(FILES)?
        .query_map([question.text("path_prefix")], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let (are, they) = if files.len() == 1 { ("file is", "it") } else { ("files are", "they") };
    Ok((!files.is_empty()).then(|| {
        format!(
            "{} {are} not in the loaded coverage, so {they} can't be ranked. That is not the same as 0 %. Most changes and branches first: {}.",
            js::with_commas(files.len()),
            first_files(&files)
        )
    }))
}
