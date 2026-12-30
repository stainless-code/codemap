//! Remarks about files that a recipe lists, or that nobody follows.

use codemap_answers::Rows;
use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;
use rustc_hash::FxHashSet;

use super::texts;
use crate::Question;

const RENAMED: [(&str, &str); 1] = [("untested-and-dead", "exported-functions-without-callers")];

/// A comment that names a recipe under its old name.
pub(super) fn old_ignore_comments(
    question: &Question,
    db: &Connection,
) -> rusqlite::Result<Option<String>> {
    let id = question.recipe_id();
    let Some((old, _)) = RENAMED.iter().find(|(_, now)| *now == id) else {
        return Ok(None);
    };
    let sql =
        format!("SELECT DISTINCT file_path FROM suppressions WHERE recipe_id = '{old}' ORDER BY 1");
    let files = texts(db, &sql)?;
    Ok(files.first().map(|first| {
        let others = match files.len() - 1 {
            0 => String::new(),
            more => format!(" and {more} more"),
        };
        format!(
            "Ignore comments with the old name \"{old}\" have no effect. Write \"{id}\" in {first}{others}."
        )
    }))
}

const FEWEST_IN_FOLDER: usize = 10;

/// Many files of one folder that nothing imports: probably something loads the
/// whole folder.
pub(super) fn crowded_folder(
    question: &Question,
    db: &Connection,
) -> rusqlite::Result<Option<String>> {
    if question.recipe_id() != "unreached-files" || !question.text("path_prefix").is_empty() {
        return Ok(None);
    }
    let params = question.recipe.map_or_default(codemap_recipes::Recipe::params);
    let Some(limit) = params.iter().position(|param| param.name == "row_limit") else {
        return Ok(None);
    };
    let mut values = question.values.to_vec();
    values[limit] = Value::Integer(-1);
    let Rows { columns, rows } = Rows::read(db, question.sql, &values)?;
    let place = columns.iter().position(|column| column == "file_path");
    let paths: Vec<&str> = rows
        .iter()
        .filter_map(|row| match &row[place?] {
            Value::Text(path) => Some(&**path),
            _ => None,
        })
        .collect();
    let rows_in = |folder: &str| paths.iter().filter(|path| path.starts_with(folder)).count();
    let mut count =
        db.prepare("SELECT count(*) FROM files WHERE substr(path, 1, length(?1)) = ?1")?;
    let mut files_in = |folder: &str| -> rusqlite::Result<usize> {
        let files: i64 = count.query_row([folder], |row| row.get(0))?;
        Ok(usize::try_from(files).unwrap_or_default())
    };
    let folders =
        paths.iter().flat_map(|path| path.match_indices('/').map(|(slash, _)| &path[..=slash]));
    let mut seen = FxHashSet::default();
    let all = files_in("")?;
    let mut crowded: Vec<(&str, usize)> = Vec::new();
    for folder in folders.filter(|folder| seen.insert(*folder)) {
        let rows = rows_in(folder);
        if rows * 2 <= paths.len() {
            continue;
        }
        let files = files_in(folder)?;
        if rows * 2 > files && files * 2 < all {
            crowded.push((folder, rows));
        }
    }
    crowded.sort_by_key(|(folder, _)| js::utf16_len(folder));
    let Some((_, most)) = crowded.first().copied() else {
        return Ok(None);
    };
    // The deepest one that still has nearly all of them.
    let folder = crowded.iter().rev().find(|(_, rows)| rows * 10 >= most * 9);
    Ok(folder.filter(|(_, rows)| *rows >= FEWEST_IN_FOLDER).map(|(folder, rows)| {
        format!(
            "{} of {} rows are in {folder}. If something loads the files there by their folder, add \"{folder}**\" to `entryFiles` in the Codemap config. Then they and what they import count as reached.",
            js::with_commas(*rows),
            js::with_commas(paths.len())
        )
    }))
}
