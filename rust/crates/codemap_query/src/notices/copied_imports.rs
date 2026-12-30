//! `clones leaves out 12 copies that are only lists of imports.`

use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;

use crate::Question;

const PLACES: &str = "
    SELECT i.group_id, i.file_path
    FROM clone_groups g JOIN clone_instances i ON i.group_id = g.id
    WHERE g.is_imports AND g.token_length >= ?1
      AND (?2 OR i.file_path NOT IN (SELECT path FROM test_files))
    ORDER BY i.group_id";

/// Counts with the filters of the recipe. Its limit doesn't matter.
pub(super) fn find(question: &Question, db: &Connection) -> rusqlite::Result<Option<String>> {
    let number = |name| match question.value(name) {
        Some(Value::Integer(number)) => Some(*number),
        _ => None,
    };
    let id = question.bundled_id();
    if !matches!(id, "clones" | "files-by-duplicated-tokens" | "copies-of-file")
        || number("include_imports") != Some(0)
    {
        return Ok(None);
    }
    let least_tokens = number("min_tokens").unwrap_or_default();
    let has_tests = number("include_tests") != Some(0);
    let places: Vec<(i64, String)> = db
        .prepare(PLACES)?
        .query_map((least_tokens, has_tests), |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;

    let folder = question.text("path_prefix");
    let least_places = usize::try_from(number("min_count").unwrap_or(1)).unwrap_or_default();
    let left_out = places
        .chunk_by(|(group, _), (next, _)| group == next)
        .filter(|places| {
            let files = places.iter().map(|(_, file)| file);
            let shown: Vec<&String> = files.filter(|file| file.starts_with(folder)).collect();
            let is_shown = match id {
                "clones" => shown.len() >= least_places,
                "copies-of-file" => shown.iter().any(|file| *file == question.text("target")),
                _ => places.len() > 1 && !shown.is_empty(),
            };
            let is_changed = question
                .changed_files
                .is_none_or(|changed| shown.iter().any(|file| changed.contains(*file)));
            is_shown && is_changed
        })
        .count();
    let copies = match left_out {
        0 => return Ok(None),
        1 => "copy that is only a list",
        _ => "copies that are only lists",
    };
    Ok(Some(format!(
        "{id} leaves out {} {copies} of imports. To see them, set include_imports=true.",
        js::with_commas(left_out)
    )))
}
