//! Code Quality of GitLab.

use codemap_answers::Row;
use codemap_recipes::Recipe;
use codemap_text::js;
use serde_json::{Value, json};

use super::message::message;
use super::{above_zero, place};
use crate::signals::hash;

pub fn codeclimate(rows: &[Row], recipe: Option<&Recipe>) -> String {
    let id = recipe.map_or("adhoc", |recipe| &recipe.id);
    let issues = rows.iter().filter_map(|row| {
        let path = place(row)?;
        // GitLab needs a line.
        let line = above_zero(row, "line_start").cloned().unwrap_or_else(|| 1.into());
        let about = message(row, false);
        let key = [id, path, &js::stringify(&line), id, &about].join("\0");
        Some(json!({
            "description": about,
            "check_name": id,
            "fingerprint": &hash(&key)[..16],
            "severity": "minor",
            "location": { "path": path, "lines": { "begin": line } },
        }))
    });
    js::stringify_pretty(&issues.collect::<Value>())
}
