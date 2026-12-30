//! One Markdown comment for a pull request, from the reports of other commands.

use codemap_project::Refusal;
use codemap_project::config::GateLevel;
use codemap_text::js;
use indexmap::IndexMap;
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::changes::{self, ChangeFacts};
use crate::comment::{Part, Parts, code, first_rows, fit};
use crate::cycles::{CycleRow, ImportCycle};
use crate::gate::{self, GateChanges, GateOutcome, GateResult, Status};
use crate::sarif;

#[derive(Debug, Serialize)]
pub struct Comment {
    pub markdown: String,
    /// The reports say nothing about the change.
    pub is_empty: bool,
}

enum Report {
    Gates(Box<GateResult>),
    Changes(Box<ChangeFacts>),
    Sarif(sarif::Document),
    Error(String),
}

pub(crate) struct Section {
    pub(crate) parts: Parts,
    pub(crate) command: Option<String>,
    pub(crate) is_empty: bool,
}

/// In the order of the reports, but failed gates come first. A project without
/// gates needs no section about them.
pub fn render(reports: Vec<Value>) -> Result<Comment, Refusal> {
    let reports: Vec<Report> = reports.into_iter().map(Report::read).collect::<Result<_, _>>()?;
    let has_others = !reports.iter().all(Report::is_without_gates);
    let mut reports: Vec<Report> =
        reports.into_iter().filter(|one| !(has_others && one.is_without_gates())).collect();
    reports.sort_by_key(|report| !report.has_failed_gate());
    let named_by_gates: FxHashSet<String> =
        reports.iter().flat_map(Report::settings_of_gates).cloned().collect();
    let sections: Vec<Section> =
        reports.into_iter().map(|report| report.describe(&named_by_gates)).collect();
    let command = sections.first().and_then(|section| section.command.clone());
    let is_empty = sections.iter().all(|section| section.is_empty);
    let mut parts = Parts::new();
    for section in sections {
        if !parts.is_empty() {
            parts.push("".into());
        }
        parts.extend(section.parts);
    }
    Ok(Comment { markdown: fit(&parts, command.as_deref()), is_empty })
}

fn read<T: for<'de> Deserialize<'de>>(report: Value) -> Result<T, Refusal> {
    serde_json::from_value(report)
        .map_err(|error| Refusal(format!("a report of another version can't be read: {error}")))
}

impl Report {
    fn read(report: Value) -> Result<Self, Refusal> {
        let is_list = |name: &str| report.get(name).is_some_and(Value::is_array);
        if is_list("gates") {
            return read(report).map(|gates| Self::Gates(Box::new(gates)));
        }
        if is_list("runs") {
            return read(report).map(Self::Sarif);
        }
        if report.get("declarations").is_some() && report.get("lost_last_use").is_some() {
            return read(report).map(|facts| Self::Changes(Box::new(facts)));
        }
        if let Some(error) = report.get("error").and_then(Value::as_str) {
            return Ok(Self::Error(error.to_owned()));
        }
        Err(Refusal("a report must be the output of `codemap changes --json`, `codemap gate --json`, or a command with `--format sarif`.".to_owned()))
    }

    fn is_without_gates(&self) -> bool {
        let Self::Gates(result) = self else { return false };
        let has_changes =
            matches!(&result.changes, Some(GateChanges::Read { gates, .. }) if !gates.is_empty());
        result.gates.is_empty() && !has_changes
    }

    fn has_failed_gate(&self) -> bool {
        matches!(self, Self::Gates(result) if result.gates.iter().any(GateOutcome::is_failed))
    }

    fn settings_of_gates(&self) -> &[String] {
        match self {
            Self::Gates(result) => match &result.changes {
                Some(GateChanges::Read { settings, .. }) => settings,
                _ => &[],
            },
            _ => &[],
        }
    }

    fn describe(self, named_by_gates: &FxHashSet<String>) -> Section {
        match self {
            Self::Gates(result) => describe_gates(&result),
            Self::Sarif(document) => document.describe(),
            Self::Changes(mut facts) => {
                if let Some(settings) = &mut facts.changed_settings {
                    settings.retain(|name| !named_by_gates.contains(name));
                }
                Section {
                    parts: changes::describe(&facts),
                    command: Some(changes::COMMAND.to_owned()),
                    is_empty: changes::is_without_facts(&facts),
                }
            }
            Self::Error(error) => Section {
                parts: vec![format!("## codemap could not finish\n\n{}", code(&error)).into()],
                command: None,
                is_empty: false,
            },
        }
    }
}

fn describe_gates(result: &GateResult) -> Section {
    let GateResult { status, gates, changes, .. } = result;
    let (failed, passed): (Vec<_>, Vec<_>) = gates.iter().partition(|gate| gate.is_failed());
    let status = match status {
        Status::Pass => "pass",
        Status::Warn => "warn",
        Status::Fail => "fail",
    };
    let mut parts: Parts = vec![format!("## codemap gates\n\nStatus: {status}").into()];
    parts.extend(failed.iter().flat_map(|gate| describe_gate(gate)));
    let notices = result.notices();
    if !notices.is_empty() {
        parts.push("".into());
        parts.extend(notices.iter().map(|notice| format!("- {}", code(notice)).into()));
    }
    parts.extend(passed.iter().flat_map(|gate| describe_gate(gate)));
    let has_grown = |gate: &GateOutcome| matches!(gate, GateOutcome::Counted(gate) if !gate.grown_cycles.is_empty());
    Section {
        parts,
        command: Some(gate::COMMAND.to_owned()),
        is_empty: failed.is_empty()
            && !changes.as_ref().is_some_and(GateChanges::has_any)
            && !gates.iter().any(has_grown),
    }
}

fn describe_gate(gate: &GateOutcome) -> Vec<Part> {
    let level = match gate.level() {
        GateLevel::Error => "error",
        GateLevel::Warning => "warning",
        GateLevel::Note => "note",
    };
    let verdict = format!("{} ({level})", if gate.is_failed() { "fail" } else { "pass" });
    let mut parts: Vec<Part> =
        vec!["".into(), format!("### {}", code(gate.name())).into(), "".into()];
    let counted = match gate {
        GateOutcome::Broken(broken) => {
            parts.push(format!("{verdict}: can't run: {}", code(&broken.error)).into());
            return parts;
        }
        GateOutcome::Counted(counted) => counted,
    };
    parts.push(format!("{verdict}: {}", counted.describe_count()).into());
    if !gate.is_failed() {
        return parts;
    }
    if let Some(message) = &counted.message {
        parts.extend(["".into(), code(message).into()]);
    }
    parts.extend(["".into(), describe_rows(&counted.rows)]);
    parts
}

fn describe_rows(rows: &[Map<String, Value>]) -> Part {
    let cycles: Option<Vec<CycleRow>> = rows.iter().map(CycleRow::from_row).collect();
    let Some(cycles) = cycles.filter(|cycles| !cycles.is_empty()) else {
        return first_rows(rows, describe_row, Some(gate::COMMAND));
    };
    let mut first_of: IndexMap<i64, String> = IndexMap::new();
    for (row, cycle) in rows.iter().zip(cycles) {
        let CycleRow { cycle_id, cycle_size, kind, path, .. } = cycle;
        first_of.entry(cycle_id).or_insert_with(|| {
            let cycle = ImportCycle { kind, files: cycle_size, path };
            format!("{}{}", changes::describe_cycle(&cycle), signal_of(row))
        });
    }
    let lines: Vec<String> = first_of.into_values().collect();
    first_rows(&lines, Clone::clone, Some(gate::COMMAND))
}

fn signal_of(row: &Map<String, Value>) -> String {
    let signal = row.get("signal_id").and_then(Value::as_str);
    signal
        .filter(|signal| !signal.is_empty())
        .map_or_else(String::new, |id| format!(" {}", code(id)))
}

fn describe_row(row: &Map<String, Value>) -> String {
    let text = |column: &str| {
        row.get(column).filter(|value| !value.is_null()).map(|value| match value {
            Value::String(text) => text.clone(),
            value => js::stringify(value),
        })
    };
    let signal = signal_of(row);
    let Some(path) = ["file_path", "path", "to_path"].into_iter().find_map(text) else {
        return code(&js::stringify(&Value::Object(row.clone())));
    };
    if let Some(from) = text("from_path") {
        return format!("{} → {}{signal}", code(&from), code(&path));
    }
    let line = row.get("line_start").and_then(Value::as_f64).filter(|line| *line > 0.0);
    let place = line.map_or_else(|| path.clone(), |line| format!("{path}:{}", js::number(line)));
    match (text("name"), text("kind")) {
        (Some(name), Some(kind)) => {
            format!("{} ({}) — {}{signal}", code(&name), code(&kind), code(&place))
        }
        (Some(name), None) => format!("{} — {}{signal}", code(&name), code(&place)),
        _ => format!("{}{signal}", code(&place)),
    }
}
