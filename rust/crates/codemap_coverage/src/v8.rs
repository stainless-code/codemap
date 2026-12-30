//! What V8 writes itself, into the folder that `NODE_V8_COVERAGE` names.

use std::cmp::Reverse;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use codemap_project::Refusal;
use codemap_text::js;
use rustc_hash::FxHashMap;
use serde::Deserialize;

use crate::report::{FileReport, Report, Statement};
use crate::source_map::{Compiled, SourceMap};
use crate::sources::confined;
use crate::{bytes, refusal, url};

#[derive(Default, Deserialize)]
struct Payload {
    #[serde(default)]
    result: Option<Vec<Script>>,
    /// Of the scripts that aren't what their file has, such as TypeScript.
    #[serde(default, rename = "source-map-cache")]
    compiled: FxHashMap<String, Compiled>,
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

/// What one process ran of a file.
struct Run {
    ranges: Rc<[Range]>,
    /// The way from the code that ran to the file, and which of its sources it is.
    map: Option<(Rc<SourceMap>, usize)>,
}

pub(crate) fn read(root: &Path, folder: &Path, files: &[PathBuf]) -> Result<Report, Refusal> {
    let mut scripts = 0;
    let mut runs_of: BTreeMap<PathBuf, Vec<Run>> = BTreeMap::new();
    let mut report = Report::default();
    for file in files {
        let json = bytes(file)?;
        let Payload { result, mut compiled } = serde_json::from_slice(&json).or_else(|error| {
            // Valid, but about something else.
            if error.is_data() { Ok(Payload::default()) } else { Err(not_json(file)) }
        })?;
        for Script { url, functions } in result.unwrap_or_default() {
            scripts += 1;
            let Some(path) = url::to_path(&url) else { continue };
            let ranges: Rc<[Range]> =
                functions.into_iter().flat_map(|function| function.ranges).collect();
            let Some(compiled) = compiled.remove(&url) else {
                runs_of.entry(path).or_default().push(Run { ranges, map: None });
                continue;
            };
            let Some(map) = compiled.map(&path).map(Rc::new) else {
                report.compiled.insert(path.to_string_lossy().into_owned());
                continue;
            };
            for (index, source) in map.sources.iter().enumerate() {
                let Some(source) = source else { continue };
                let map = Some((Rc::clone(&map), index));
                let run = Run { ranges: Rc::clone(&ranges), map };
                runs_of.entry(source.clone()).or_default().push(run);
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
    for (path, runs) in runs_of {
        let Ok(confined) = confined(root, &path) else {
            report.refused.push(path.to_string_lossy().into_owned());
            continue;
        };
        let Ok(source) = fs::read(&confined) else { continue };
        report.files.push(FileReport {
            path: confined.to_string_lossy().into_owned(),
            statements: statements(&String::from_utf8_lossy(&source), &runs),
            functions: Vec::new(),
        });
    }
    Ok(report)
}

fn not_json(file: &Path) -> Refusal {
    refusal(format!("{} is not valid JSON.", file.display()))
}

/// The lines that V8 says something about. One that ran in any process has run.
fn statements(source: &str, runs: &[Run]) -> Vec<Statement> {
    // V8 never sees it.
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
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
    for Run { ranges, map } in runs {
        let mut ranges = ranges.to_vec();
        // The innermost range comes last, and wins.
        ranges.sort_by_key(|range| {
            Reverse(i64::from(range.end_offset) - i64::from(range.start_offset))
        });
        let mut lines: Vec<Option<bool>> = vec![None; has_run.len()];
        for Range { start_offset, end_offset, count } in ranges {
            let (first, last) = match map {
                None => (line_at(start_offset), line_at(end_offset.min(length).saturating_sub(1))),
                Some((map, index)) => match map.lines(*index, start_offset, end_offset) {
                    Some(lines) => lines,
                    None => continue,
                },
            };
            if let Some(lines) = lines.get_mut(first..=last) {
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
