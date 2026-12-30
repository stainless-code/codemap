//! A row may say which state of the code it was found in, as `evidence_hash`.

use codemap_text::{hash, js};
use serde_json::{Value, json};

use crate::answer::Reason;
use crate::rows::{Edit, Row, is_hash};

const VERSION: u32 = 1;

/// Hashes the row, without its place, and the contents of the files it names.
/// `hash_of` answers with the hash of an indexed file.
pub fn evidence_hash<E>(
    row: &Row,
    mut hash_of: impl FnMut(&str) -> Result<Option<String>, E>,
) -> Result<String, E> {
    let files = named_files(row)
        .into_iter()
        .map(|path| Ok(json!({ "path": path, "content_hash": hash_of(path)? })))
        .collect::<Result<Vec<_>, _>>()?;
    let cited: Row = row
        .iter()
        .filter(|(column, value)| is_cited(column, value))
        .map(|(column, value)| (column.clone(), value.clone()))
        .collect();
    Ok(hash(&sorted(&json!({ "v": VERSION, "row": cited, "files": files }))))
}

/// Nothing if the row still says what the index says.
pub(crate) fn check<E>(
    row: &Row,
    recorded: &str,
    mut hash_of: impl FnMut(&str) -> Result<Option<String>, E>,
) -> Result<Option<Reason>, E> {
    if !is_hash(recorded) {
        return Ok(Some(Reason::InvalidEvidence));
    }
    let mut is_known = true;
    let found = evidence_hash(row, |path| {
        let hash = hash_of(path)?;
        is_known &= hash.is_some();
        Ok(hash)
    })?;
    Ok(if !is_known {
        Some(Reason::EvidenceUnverifiable)
    } else if found.eq_ignore_ascii_case(recorded) {
        None
    } else {
        Some(Reason::EvidenceStale)
    })
}

fn named_files(row: &Row) -> Vec<&str> {
    let mut files: Vec<&str> = row
        .iter()
        .filter(|(column, _)| {
            let column = column.to_ascii_lowercase();
            matches!(&*column, "file" | "path")
                || column.ends_with("_file_path")
                || column.ends_with("_path")
        })
        .filter_map(|(_, value)| value.as_str())
        .filter(|path| !path.is_empty())
        .collect();
    files.sort_by(|a, b| js::compare(a, b));
    files.dedup();
    files
}

fn is_cited(column: &str, value: &Value) -> bool {
    let column = column.to_lowercase();
    let is_time =
        matches!(&*column, "mtime" | "last_modified" | "run_count") || column.ends_with("_at");
    let is_number_of_row = (column == "id" || (column.ends_with("_id") && column.len() > 3))
        && value.as_f64().is_some_and(|number| number.fract() == 0.0);
    let is_anchor =
        matches!(&*column, "signal_id" | "evidence_hash" | "row_key" | "if_hash" | "actions");
    !(is_time || is_number_of_row || is_anchor || is_position(&column))
}

/// `line`, `line_start`, `to_line_no`, `column`, `column_of_name`, `col_end`.
fn is_position(column: &str) -> bool {
    let places = std::iter::once(0).chain(column.match_indices('_').map(|(at, _)| at + 1));
    let mut words = places.map(|at| &column[at..]);
    words.any(|rest| {
        let is_one_of = |rest: &str| matches!(rest, "" | "_start" | "_end" | "_number" | "_no");
        rest.strip_prefix("line").is_some_and(is_one_of)
            || rest.strip_prefix("col").is_some_and(is_one_of)
            || rest
                .strip_prefix("column")
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('_'))
    })
}

/// JSON with the keys of each object in the order of `sort()`.
fn sorted(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let items: Vec<_> = items.iter().map(sorted).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.iter().collect();
            fields.sort_by(|(a, _), (b, _)| js::compare(a, b));
            let fields: Vec<_> = fields
                .into_iter()
                .map(|(key, value)| format!("{}:{}", Value::from(key.as_str()), sorted(value)))
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        other => js::stringify(other),
    }
}

/// The edit in a row, and the evidence that it may bring along. A surface holds
/// the edit in `row`, beside its evidence.
pub(crate) fn unpack(row: &Row) -> (&Row, Option<&str>) {
    let Some(recorded) = row.get("evidence_hash") else { return (row, None) };
    let is_edit = |row: &Row| Edit::of(row).is_some();
    let nested = row.get("row").and_then(Value::as_object);
    let edit = nested.filter(|nested| !is_edit(row) && is_edit(nested)).unwrap_or(row);
    (edit, Some(recorded.as_str().unwrap_or_default()))
}
