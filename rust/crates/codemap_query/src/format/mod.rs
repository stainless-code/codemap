//! Rows for other programs: CI, code review, diagrams, badges.

mod annotations;
mod badge;
mod codeclimate;
mod diff;
mod mermaid;
mod message;
mod sarif;

use std::path::Path;

use codemap_answers::Row;
use codemap_project::{git, paths};
use serde_json::Value;

pub use annotations::{annotations, gate_annotations};
pub use badge::{BadgeAnswer, badge, badge_json};
pub use codeclimate::{CodeQualityIssue, codeclimate};
pub use diff::{Preview, diff, diff_json};
pub use mermaid::mermaid;
pub use sarif::{gate_sarif, sarif};

/// The columns that say where a finding is. The first one counts.
const PLACES: [&str; 4] = ["file_path", "path", "to_path", "from_path"];

/// Where the project is in its repository. GitHub and GitLab look for a file
/// from there.
#[derive(Clone, Debug, Default)]
pub struct Folder(String);

impl Folder {
    /// `root` is the project.
    pub fn of(root: &Path) -> Self {
        let folder =
            git::find_top(root).map(|top| paths::in_project(&top, &root.to_string_lossy()));
        Self(folder.filter(|folder| !folder.is_empty()).map_or_default(|folder| folder + "/"))
    }

    fn place(&self, row: &Row) -> Option<String> {
        Some(format!("{}{}", self.0, place(row)?))
    }
}

/// What a gate found.
#[derive(Clone, Debug)]
pub struct Gate<'a> {
    pub name: &'a str,
    /// `note`, `warning` or `error`
    pub level: &'a str,
    pub count: usize,
    /// If a finding has several rows: `2 cycles, 7 rows`.
    pub in_words: Option<&'a str>,
    /// As in the config.
    pub max: &'a Value,
    pub rows: &'a [Row],
}

impl Gate<'_> {
    /// `gate: 3 found, your limit is 2`
    fn result(&self) -> String {
        let Self { name, count, max, in_words, .. } = self;
        let found = in_words.map_or_else(|| format!("{count} found"), str::to_owned);
        format!("{name}: {found}, your limit is {max}")
    }
}

fn text<'a>(row: &'a Row, column: &str) -> Option<&'a str> {
    row.get(column)?.as_str().filter(|text| !text.is_empty())
}

fn place(row: &Row) -> Option<&str> {
    PLACES.iter().find_map(|column| text(row, column))
}

fn above_zero<'a>(row: &'a Row, column: &str) -> Option<&'a Value> {
    row.get(column).filter(|value| value.as_f64().is_some_and(|number| number > 0.0))
}

/// Why a program will see nothing of these rows. `format` is its option.
pub fn unusable_rows(format: &str, rows: &[Row], is_ci: bool) -> Option<String> {
    let count = rows.len();
    let has = |test: &dyn Fn(&Row) -> bool| rows.iter().any(test);
    let without = match format {
        _ if rows.is_empty() => return None,
        "badge" => return None,
        "mermaid" => {
            return (!has(&|row| text(row, "from").is_some() && text(row, "to").is_some())).then(|| {
                format!("codemap: --format mermaid: {count} row(s) have no from/to columns — these aren't edges, skipping. Mermaid needs rows shaped as {{from, to, label?, kind?}}.")
            });
        }
        _ if !is_ci && !has(&|row| place(row).is_some()) => Some(format!(
            "codemap: --format {format}: recipe / SQL emitted {count} row(s) with no file_path / path / to_path / from_path column — these aren't findings, skipping. (Aggregate recipes like index-summary don't map to {format} v1.)"
        )),
        _ => None,
    };
    let is_edit = |row: &Row| {
        text(row, "file_path").is_some()
            && above_zero(row, "line_start").is_some()
            && text(row, "before_pattern").is_some()
            && row.get("after_pattern").is_some_and(Value::is_string)
    };
    let no_edits = (format == "diff" && !has(&is_edit)).then(|| {
        format!("codemap: --format diff: {count} row(s) have no file_path/line_start/before_pattern/after_pattern columns — these aren't edits, skipping.")
    });
    let lines: Vec<String> = without.into_iter().chain(no_edits).collect();
    (!lines.is_empty()).then(|| lines.join("\n"))
}
