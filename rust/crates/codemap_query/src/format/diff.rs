//! What edits would change, as a diff for `git apply` or as JSON. It writes
//! nothing.

use std::fs;
use std::path::Path;

use codemap_answers::Row;
use codemap_edits::{Claim, Refused, claim, occurrences, with_edits};
use codemap_project::paths;
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::Value;

use super::text;

pub fn diff(rows: &[Row], root: &Path) -> String {
    let Preview { files, warnings, .. } = Preview::of(rows, root);
    // Git skips lines before the first file.
    let mut lines: Vec<String> =
        warnings.iter().map(|warning| format!("# WARNING: {warning}")).collect();
    for File { path, hunks, .. } in files.iter().filter(|file| !file.hunks.is_empty()) {
        lines.extend([format!("--- a/{path}"), format!("+++ b/{path}")]);
        for Hunk { old_start, lines: [removed, added], .. } in hunks {
            lines.push(format!("@@ -{old_start},1 +{old_start},1 @@"));
            lines.extend([format!("-{}", removed.text), format!("+{}", added.text)]);
        }
    }
    lines.join("\n")
}

pub fn diff_json(rows: &[Row], root: &Path) -> String {
    js::stringify_pretty(&Preview::of(rows, root))
}

#[derive(JsonSchema, Serialize)]
#[schemars(rename = "DiffAnswer")]
pub struct Preview {
    files: Vec<File>,
    warnings: Vec<String>,
    summary: Summary,
}

#[derive(JsonSchema, Serialize)]
#[schemars(rename = "DiffSummary")]
struct Summary {
    files: usize,
    hunks: usize,
    insertions: usize,
    deletions: usize,
    skipped: usize,
}

#[derive(JsonSchema, Serialize)]
#[schemars(rename = "DiffFile")]
struct File {
    #[serde(rename = "file_path")]
    path: String,
    hunks: Vec<Hunk>,
    /// The text isn't there any more.
    #[serde(skip_serializing_if = "is_false")]
    stale: bool,
    #[serde(skip_serializing_if = "is_false")]
    missing: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    warnings: Vec<String>,
}

/// One line that changes.
#[derive(JsonSchema, Serialize)]
#[schemars(rename = "DiffHunk")]
struct Hunk {
    old_start: u64,
    old_count: u32,
    new_start: u64,
    new_count: u32,
    lines: [Line; 2],
    /// The same text in the line that no edit means.
    ambiguity_count: usize,
}

#[derive(JsonSchema, Serialize)]
#[schemars(rename = "DiffLine")]
struct Line {
    r#type: Sign,
    text: String,
}

#[derive(JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
#[schemars(rename = "DiffSign")]
enum Sign {
    Remove,
    Add,
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde asks for it")]
const fn is_false(value: &bool) -> bool {
    !*value
}

struct Edit<'a> {
    line: u64,
    before: &'a str,
    after: &'a str,
    column: Column,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Column {
    /// The first free place in the line counts.
    Any,
    At(u64),
    /// The row has something else there.
    Invalid,
}

impl<'a> Edit<'a> {
    /// Nothing for a row that isn't an edit.
    fn read(row: &'a Row) -> Option<Self> {
        let column = row.get("column_start").filter(|column| !column.is_null());
        Some(Self {
            line: whole_number(row.get("line_start")?).filter(|line| *line > 0)?,
            before: text(row, "before_pattern")?,
            after: row.get("after_pattern")?.as_str()?,
            column: column.map_or(Column::Any, |column| {
                whole_number(column).map_or(Column::Invalid, Column::At)
            }),
        })
    }
}

fn whole_number(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "it was checked")]
    (number >= 0.0 && number.fract() == 0.0).then_some(number as u64)
}

impl Preview {
    fn of(rows: &[Row], root: &Path) -> Self {
        let mut warnings = Vec::new();
        let mut files: IndexMap<String, (File, Vec<Edit>)> = IndexMap::new();
        for row in rows {
            let Some((path, edit)) = text(row, "file_path").zip(Edit::read(row)) else {
                continue;
            };
            let inside = Some(path)
                .filter(|path| !Path::new(path).is_absolute())
                .and_then(|path| paths::below(root, &paths::resolve(root, path)));
            let leads_out = inside.is_none();
            let path = inside.unwrap_or_else(|| path.to_owned());
            let (file, edits) =
                files.entry(path.clone()).or_insert_with(|| (File::new(path.clone()), Vec::new()));
            if leads_out {
                file.missing = true;
                file.warn(&mut warnings, format!("{path}: path escapes project root"));
            } else {
                edits.push(edit);
            }
        }
        let files: Vec<File> = files
            .into_values()
            .map(|(mut file, edits)| {
                if !edits.is_empty() {
                    file.preview(root, &edits, &mut warnings);
                }
                file
            })
            .collect();
        let hunks = files.iter().map(|file| file.hunks.len()).sum();
        let summary = Summary {
            files: files.iter().filter(|file| !file.hunks.is_empty()).count(),
            hunks,
            insertions: hunks,
            deletions: hunks,
            skipped: files.iter().filter(|file| file.stale || file.missing).count(),
        };
        Self { files, warnings, summary }
    }
}

/// A line with edits.
#[derive(Default)]
struct Changing<'a> {
    claims: Vec<Claim>,
    sought: IndexSet<&'a str>,
}

impl File {
    const fn new(path: String) -> Self {
        Self { path, hunks: Vec::new(), stale: false, missing: false, warnings: Vec::new() }
    }

    fn warn(&mut self, all: &mut Vec<String>, warning: String) {
        self.warnings.push(warning.clone());
        all.push(warning);
    }

    fn preview(&mut self, root: &Path, edits: &[Edit], warnings: &mut Vec<String>) {
        let path = self.path.clone();
        let Ok(source) = fs::read(root.join(&path)) else {
            self.missing = true;
            self.warn(warnings, format!("{path}: missing or unreadable"));
            return;
        };
        let source = String::from_utf8_lossy(&source);
        let lines: Vec<&str> =
            source.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
        let line_at = |line: u64| lines.get(usize::try_from(line).ok()?.checked_sub(1)?).copied();

        let mut changing: IndexMap<u64, Changing> =
            edits.iter().map(|edit| (edit.line, Changing::default())).collect();
        // Those with a column choose first, as when they are applied.
        let mut order: Vec<(usize, &Edit)> = edits.iter().enumerate().collect();
        order.sort_by_key(|(_, edit)| edit.column == Column::Any);
        let mut refused: Vec<(usize, Refused)> = Vec::new();
        for (at, edit) in order {
            let Changing { claims, sought } = &mut changing[&edit.line];
            let column = match edit.column {
                Column::Any => Some(None),
                Column::At(column) => Some(Some(column)),
                Column::Invalid => None,
            };
            let place = line_at(edit.line).zip(column);
            let taken = place.map_or(Err(Refused::NotFound), |(line, column)| {
                claim(line, edit.before, edit.after, column, claims)
            });
            match taken {
                Ok(()) => drop(sought.insert(edit.before)),
                Err(reason) => refused.push((at, reason)),
            }
        }
        refused.sort_by_key(|(at, _)| *at);
        for (at, reason) in refused {
            let Edit { line, before, .. } = &edits[at];
            self.stale = true;
            let reason = match reason {
                Refused::NotFound => "stale line range".to_owned(),
                Refused::Taken => format!(
                    "duplicate edit on same line (every {} occurrence is already claimed)",
                    js::stringify(&Value::from(*before))
                ),
            };
            self.warn(warnings, format!("{path}:{line}: {reason}"));
        }
        for (number, Changing { mut claims, sought }) in changing {
            let Some(line) = line_at(number).filter(|_| !claims.is_empty()) else { continue };
            claims.sort_by_key(|claim| claim.place.start);
            let is_edited = |start: usize, before: &str| {
                claims.iter().any(|claim| {
                    start < claim.place.end && claim.place.start < start + before.len()
                })
            };
            let (mut all, mut others) = (0, 0);
            for before in sought {
                let starts = occurrences(line, before);
                all += starts.len();
                others += starts.iter().filter(|start| !is_edited(**start, before)).count();
            }
            if others > 0 {
                warnings.push(format!(
                    "{path}:{number}: before_pattern appears {all} times on line; {others} unaddressed (rows edit their addressed occurrences only)"
                ));
            }
            self.hunks.push(Hunk {
                old_start: number,
                old_count: 1,
                new_start: number,
                new_count: 1,
                lines: [
                    Line { r#type: Sign::Remove, text: line.to_owned() },
                    Line { r#type: Sign::Add, text: with_edits(line, &claims) },
                ],
                ambiguity_count: others,
            });
        }
    }
}
