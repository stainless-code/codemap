use codemap_text::js;
use serde_json::json;

const LABEL: &str = "codemap";

/// Without a count, nothing was measured.
pub fn badge(count: Option<usize>) -> String {
    format!("{LABEL}: {}", message(count))
}

/// For <https://shields.io/badges/endpoint-badge>, which ignores `count`.
pub fn badge_json(count: Option<usize>) -> String {
    js::stringify_pretty(&json!({
        "schemaVersion": 1,
        "label": LABEL,
        "message": message(count),
        "color": if count.is_some() { "blue" } else { "lightgrey" },
        "count": count,
    }))
}

fn message(count: Option<usize>) -> String {
    count.map_or_else(|| "not measured".to_owned(), |count| format!("{count} found"))
}
