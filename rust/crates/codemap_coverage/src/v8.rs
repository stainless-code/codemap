//! What V8 writes itself, into the folder that `NODE_V8_COVERAGE` names.

use std::cmp::Reverse;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use codemap_project::Refusal;
use codemap_text::js;
use percent_encoding::percent_decode_str;
use serde::Deserialize;

use crate::report::{FileReport, Report, Statement};
use crate::sources::confined;
use crate::{bytes, refusal};

#[derive(Default, Deserialize)]
struct Payload {
    #[serde(default)]
    result: Option<Vec<Script>>,
}

#[derive(Deserialize)]
struct Script {
    #[serde(default)]
    url: String,
    #[serde(default)]
    functions: Vec<Function>,
}

#[derive(Deserialize)]
struct Function {
    #[serde(default)]
    ranges: Vec<Range>,
}

/// In UTF-16 units.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Range {
    start_offset: u32,
    end_offset: u32,
    count: f64,
}

pub(crate) fn read(root: &Path, folder: &Path, files: &[PathBuf]) -> Result<Report, Refusal> {
    let mut scripts = 0;
    let mut ranges_of: BTreeMap<String, Vec<Vec<Range>>> = BTreeMap::new();
    for file in files {
        let json = bytes(file)?;
        let payload: Payload = serde_json::from_slice(&json).or_else(|error| {
            // Valid, but about something else.
            if error.is_data() { Ok(Payload::default()) } else { Err(not_json(file)) }
        })?;
        for script in payload.result.unwrap_or_default() {
            scripts += 1;
            if script.url.starts_with("file://") {
                let ranges = script.functions.into_iter().flat_map(|function| function.ranges);
                ranges_of.entry(script.url).or_default().push(ranges.collect());
            }
        }
    }
    if scripts == 0 {
        return Err(Refusal(format!(
            "codemap ingest-coverage --runtime: {} coverage-*.json file(s) under {} contained no V8 `result` arrays. Confirm the directory is the one NODE_V8_COVERAGE wrote to.",
            files.len(),
            folder.display()
        )));
    }
    let mut report = Report::default();
    for (url, runs) in ranges_of {
        let Some(path) = path_of(&url) else { continue };
        let Ok(confined) = confined(root, &path) else {
            report.refused.push(path.to_string_lossy().into_owned());
            continue;
        };
        let Ok(source) = fs::read(&confined) else { continue };
        report.files.push(FileReport {
            path: confined.to_string_lossy().into_owned(),
            statements: statements(&String::from_utf8_lossy(&source), runs),
            functions: Vec::new(),
        });
    }
    Ok(report)
}

fn not_json(file: &Path) -> Refusal {
    refusal(format!("{} is not valid JSON.", file.display()))
}

/// The lines that V8 says something about. One that ran in any process has run.
fn statements(source: &str, runs: Vec<Vec<Range>>) -> Vec<Statement> {
    let mut starts = vec![0];
    let mut length = 0;
    for line in source.split_inclusive('\n') {
        length += js::utf16_len(line);
        if line.ends_with('\n') {
            starts.push(length);
        }
    }
    let line_at = |offset: u32| starts.partition_point(|&start| start <= offset).max(1);
    let mut has_run: Vec<Option<bool>> = vec![None; starts.len() + 1];
    for mut ranges in runs {
        // The innermost range comes last, and wins.
        ranges.sort_by_key(|range| {
            Reverse(i64::from(range.end_offset) - i64::from(range.start_offset))
        });
        let mut lines: Vec<Option<bool>> = vec![None; has_run.len()];
        for Range { start_offset, end_offset, count } in ranges {
            let last = line_at(end_offset.min(length).saturating_sub(1));
            if let Some(lines) = lines.get_mut(line_at(start_offset)..=last) {
                lines.fill(Some(count > 0.0));
            }
        }
        for (all, one) in has_run.iter_mut().zip(lines) {
            *all = (*all).max(one);
        }
    }
    (0..)
        .zip(has_run)
        .filter_map(|(line, has_run)| {
            Some(Statement { line, column: None, end_line: None, is_hit: has_run? })
        })
        .collect()
}

/// `fileURLToPath` of Node
fn path_of(url: &str) -> Option<PathBuf> {
    let rest = url.strip_prefix("file://")?;
    let rest = rest.split(['?', '#']).next()?;
    let (host, path) = rest.split_at(rest.find('/')?);
    let lower = path.to_ascii_lowercase();
    if lower.contains("%2f") || cfg!(windows) && lower.contains("%5c") {
        return None;
    }
    let path = percent_decode_str(path).decode_utf8().ok()?;
    let is_here = host.is_empty() || host == "localhost";
    if cfg!(windows) {
        // `/C:/folder`, and `//server/share`
        return Some(if is_here {
            PathBuf::from(path.trim_start_matches('/'))
        } else {
            PathBuf::from(format!("//{host}{path}"))
        });
    }
    is_here.then(|| PathBuf::from(&*path))
}
