use codemap_text::js;
use schemars::JsonSchema;
use serde::Serialize;

const LABEL: &str = "codemap";

/// Without a count, nothing was measured.
pub fn badge(count: Option<usize>) -> String {
    format!("{LABEL}: {}", message(count))
}

/// An endpoint of shields.io, and the count.
#[derive(Debug, JsonSchema, Serialize)]
pub struct BadgeAnswer {
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    label: &'static str,
    message: String,
    color: &'static str,
    /// `null` if the data for it is missing, such as coverage.
    count: Option<usize>,
}

/// For <https://shields.io/badges/endpoint-badge>, which ignores `count`.
pub fn badge_json(count: Option<usize>) -> String {
    js::stringify_pretty(&BadgeAnswer {
        schema_version: 1,
        label: LABEL,
        message: message(count),
        color: if count.is_some() { "blue" } else { "lightgrey" },
        count,
    })
}

fn message(count: Option<usize>) -> String {
    count.map_or_else(|| "not measured".to_owned(), |count| format!("{count} found"))
}
