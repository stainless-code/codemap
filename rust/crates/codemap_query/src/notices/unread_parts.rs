//! `Codemap can't read a part of the code at 2 of these rows.`

use codemap_db::rusqlite::types::Value;
use codemap_db::{rusqlite, unread_parts};
use codemap_text::js;
use rustc_hash::FxHashSet;

use super::has_rows;
use crate::Prepared;

const SHOWN: usize = 3;

/// Rows about a definition at such a part. A row about anything else says nothing that
/// the part could make wrong.
pub(super) fn find(asked: &Prepared) -> rusqlite::Result<Option<String>> {
    let db = asked.db;
    if !has_rows(db, "SELECT 1 FROM parse_errors WHERE line_end IS NOT NULL")? {
        return Ok(None);
    }
    let Ok(found) = asked.rows() else { return Ok(None) };
    let rows = found.into_objects();
    let mut line_end = db.prepare_cached(
        "SELECT name, line_end FROM symbols WHERE file_path = ? AND line_start = ? ORDER BY id",
    )?;
    let mut seen = FxHashSet::default();
    let mut places = Vec::new();
    for row in &rows {
        let (Some(path), Some(line)) = (
            row.get("file_path").and_then(serde_json::Value::as_str),
            row.get("line_start").and_then(serde_json::Value::as_u64),
        ) else {
            continue;
        };
        if !seen.insert((path, line)) {
            continue;
        }
        let values = [Value::Text(path.to_owned()), Value::Integer(line.cast_signed())];
        let mut symbols = line_end.query(values)?;
        let Some(symbol) = symbols.next()? else { continue };
        let (name, last): (String, u32) = (symbol.get(0)?, symbol.get(1)?);
        let first = u32::try_from(line).unwrap_or(u32::MAX);
        if unread_parts::at(db, path, first, last)?.is_some() {
            places.push(format!("{name} ({path}:{line})"));
        }
    }
    let more = places.len().saturating_sub(SHOWN);
    let more =
        if more > 0 { format!(" and {} more", js::with_commas(more)) } else { String::new() };
    let what = match places.len() {
        0 => return Ok(None),
        1 => "1 of these definitions".to_owned(),
        count => format!("{} of these definitions", js::with_commas(count)),
    };
    places.truncate(SHOWN);
    Ok(Some(format!(
        "Codemap can't read a part of the code in or next to {what}, so what it says there may be wrong: {}{more}.",
        places.join(", ")
    )))
}
