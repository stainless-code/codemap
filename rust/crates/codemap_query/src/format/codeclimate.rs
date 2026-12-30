//! Code Quality of GitLab.

use codemap_answers::Row;
use codemap_recipes::Recipe;
use codemap_text::js;
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::Value;

use super::message::message;
use super::{Folder, above_zero};
use crate::signals::hash;

/// One finding in the report that GitLab reads.
#[derive(Debug, JsonSchema, Serialize)]
pub struct CodeQualityIssue<'a> {
    description: String,
    check_name: &'a str,
    fingerprint: String,
    severity: &'static str,
    location: CodeQualityPlace,
}

#[derive(Debug, JsonSchema, Serialize)]
struct CodeQualityPlace {
    path: String,
    lines: CodeQualityLines,
}

#[derive(Debug, JsonSchema, Serialize)]
struct CodeQualityLines {
    #[schemars(with = "f64")]
    begin: Value,
}

pub fn codeclimate(rows: &[Row], recipe: Option<&Recipe>, folder: &Folder) -> String {
    let id = recipe.map_or("adhoc", |recipe| &recipe.id);
    let issues = rows.iter().filter_map(|row| {
        let path = folder.place(row)?;
        // GitLab needs a line.
        let line = above_zero(row, "line_start").cloned().unwrap_or_else(|| 1.into());
        let about = message(row, false);
        let key = [id, &path, &js::stringify(&line), id, &about].join("\0");
        Some(CodeQualityIssue {
            description: about,
            check_name: id,
            fingerprint: hash(&key)[..16].to_owned(),
            severity: "minor",
            location: CodeQualityPlace { path, lines: CodeQualityLines { begin: line } },
        })
    });
    js::stringify_pretty(&issues.collect::<Vec<_>>())
}
