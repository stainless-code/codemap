use codemap_answers::Row;
use codemap_text::js;
use serde_json::Value;

use super::{PLACES, text};

const LINES: [&str; 2] = ["line_start", "line_end"];
const SIGNALS: [&str; 2] = ["signal_id", "evidence_hash"];

/// All of a row that isn't its place, in one line: `save (method): calls=3`.
pub(super) fn message(row: &Row, is_gate: bool) -> String {
    let name = text(row, "name").map(|name| match text(row, "kind") {
        Some(kind) => format!("{name} ({kind})"),
        None => name.to_owned(),
    });
    let is_said = |column: &str| {
        PLACES.contains(&column)
            || LINES.contains(&column)
            || matches!(column, "name" | "kind")
            || is_gate && SIGNALS.contains(&column)
    };
    let others: Vec<String> = row
        .iter()
        .filter(|(column, value)| !is_said(column) && !value.is_null())
        .map(|(column, value)| format!("{column}={}", plain(value)))
        .collect();
    let others = (!others.is_empty()).then(|| others.join(", "));
    let parts: Vec<String> = name.into_iter().chain(others).collect();
    if !parts.is_empty() {
        return parts.join(": ");
    }
    let places = PLACES.iter().rev().filter_map(|column| row.get(*column));
    let places: Vec<String> = places.filter(|value| !value.is_null()).map(plain).collect();
    let places = places.join(" → ");
    if places.is_empty() { "(no message)".to_owned() } else { places }
}

fn plain(value: &Value) -> String {
    value.as_str().map_or_else(|| js::stringify(value), str::to_owned)
}
