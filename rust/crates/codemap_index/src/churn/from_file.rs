//! The setting `churn.file`: rows that someone else computed, as JSON.

use std::fs;
use std::path::Path;

use codemap_project::paths;
use codemap_text::js;
use rustc_hash::FxHashSet;
use serde_json::Value;

use super::{Row, computed_now};

pub(super) struct Problem {
    pub(super) reason: String,
    /// The file is fine, but it isn't about this project.
    pub(super) names_no_indexed_file: bool,
}

pub(super) fn read(
    root: &Path,
    file: &Path,
    indexed: &FxHashSet<String>,
) -> Result<Vec<Row>, Problem> {
    let problem = |reason| Problem { reason, names_no_indexed_file: false };
    let rows = read_rows(file).map_err(problem)?;
    let count = rows.len();
    let mut seen = FxHashSet::default();
    let rows: Vec<Row> = rows
        .into_iter()
        .filter_map(|row| Some(Row { path: in_project(root, &row.path)?, ..row }))
        .filter(|row| seen.insert(row.path.clone()))
        .collect();
    if rows.is_empty() {
        let end = if count == 1 { "" } else { "s" };
        return Err(problem(format!(
            "churn JSON has no usable file_path: all {count} row{end} point outside the project root ({})",
            root.display()
        )));
    }
    let count = rows.len();
    let rows: Vec<Row> = rows.into_iter().filter(|row| indexed.contains(&row.path)).collect();
    if rows.is_empty() {
        return Err(Problem {
            reason: format!("churn JSON has no rows for indexed files ({count} skipped)"),
            names_no_indexed_file: true,
        });
    }
    Ok(rows)
}

fn in_project(root: &Path, path: &str) -> Option<String> {
    let path = paths::in_project(root, &path.replace('\\', "/"));
    let is_inside = !path.is_empty() && path != ".." && !path.starts_with("../");
    is_inside.then_some(path)
}

fn read_rows(file: &Path) -> Result<Vec<Row>, String> {
    let text = fs::read_to_string(file)
        .map_err(|_| format!("churn file not found: {}", file.display()))?;
    let content: Value = serde_json::from_str(&text)
        .map_err(|_| format!("churn file is not valid JSON: {}", file.display()))?;
    let items = content.as_array().ok_or("churn JSON must be an array of file_churn rows")?;
    let mut seen = FxHashSet::default();
    let mut rows = Vec::new();
    for item in items {
        if item.is_null() || !(item.is_object() || item.is_array()) {
            return Err("each churn row must be an object".to_owned());
        }
        let path = item.get("file_path").and_then(Value::as_str).filter(|path| !path.is_empty());
        let path = path.ok_or("file_path must be a non-empty string")?;
        if !seen.insert(path) {
            return Err(format!("duplicate file_path in churn JSON: {path}"));
        }
        let lines = |name| item.get(name).filter(|value| !value.is_null()).and_then(as_number);
        rows.push(Row {
            path: path.to_owned(),
            commits: item.get("commit_count").and_then(as_number).unwrap_or(0.0),
            weighted_commits: item.get("weighted_commits").and_then(as_number).unwrap_or(0.0),
            trend: trend(item.get("churn_trend"))?,
            lines_added: lines("lines_added"),
            lines_removed: lines("lines_removed"),
            last_commit_at: item
                .get("last_commit_at")
                .filter(|value| !value.is_null())
                .map(as_text),
            computed_at: item
                .get("computed_at")
                .and_then(Value::as_str)
                .map_or_else(computed_now, str::to_owned),
            days: None,
        });
    }
    if rows.is_empty() {
        return Err("churn JSON must contain at least one row".to_owned());
    }
    Ok(rows)
}

fn trend(value: Option<&Value>) -> Result<Option<String>, String> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(trend)) if matches!(&**trend, "accelerating" | "stable" | "cooling") => {
            Ok(Some(trend.clone()))
        }
        Some(Value::String(trend)) => {
            Err(format!("churn_trend must be accelerating, stable, or cooling (got {trend})"))
        }
        Some(_) => Err("churn_trend must be accelerating, stable, cooling, or null".to_owned()),
    }
}

/// `Number(value)` of JavaScript, for the values that make sense here.
fn as_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::Bool(is_one) => Some(f64::from(u8::from(*is_one))),
        Value::String(text) => {
            js::trim(text).parse().ok().filter(|number: &f64| number.is_finite())
        }
        _ => None,
    }
}

fn as_text(value: &Value) -> String {
    value.as_str().map_or_else(|| js::stringify(value), str::to_owned)
}
