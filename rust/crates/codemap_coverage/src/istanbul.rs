//! `coverage-final.json` of Istanbul, which Jest, Vitest, nyc and c8 write.

use std::collections::BTreeMap;
use std::path::Path;

use codemap_project::Refusal;
use serde::de::IgnoredAny;
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;

use crate::refusal;
use crate::report::{FileReport, Function, Report, Statement};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct File {
    path: Option<String>,
    statement_map: BTreeMap<String, Location>,
    s: BTreeMap<String, Option<f64>>,
    #[serde(default)]
    fn_map: Option<BTreeMap<String, Named>>,
    /// It is gone once a reporter has led the places back to the source.
    #[serde(default)]
    input_source_map: Option<IgnoredAny>,
}

#[derive(Deserialize)]
struct Named {
    #[serde(default)]
    name: String,
    decl: Option<Location>,
    loc: Option<Location>,
}

#[derive(Deserialize)]
struct Location {
    start: Place,
    end: Option<Place>,
}

#[derive(Deserialize)]
struct Place {
    line: Option<i64>,
    /// `null` for the end of a line.
    #[serde(default, deserialize_with = "column")]
    column: Option<i64>,
}

/// JavaScript compares `null` like 0, but nothing with what is missing.
fn column<'de, D: Deserializer<'de>>(source: D) -> Result<Option<i64>, D::Error> {
    Ok(Some(Option::deserialize(source)?.unwrap_or(0)))
}

/// An entry that isn't about a file is left out.
pub(crate) fn read(json: &[u8], path: &Path) -> Result<Report, Refusal> {
    let json = String::from_utf8_lossy(json);
    let json = json.trim_start_matches('\u{feff}');
    // The text stays out of the message, because a server may have been told to
    // read any file.
    let entries: BTreeMap<String, &RawValue> = match serde_json::from_str(json) {
        Ok(entries) => entries,
        // Valid, but no object.
        Err(error) if error.is_data() => BTreeMap::new(),
        Err(_) => return Err(refusal(format!("{} is not valid JSON.", path.display()))),
    };
    let mut report = Report::default();
    for (key, entry) in entries {
        let Ok(file) = serde_json::from_str::<File>(entry.get()) else { continue };
        if file.input_source_map.is_some() {
            report.compiled.insert(file.path.unwrap_or(key));
        } else {
            report.files.push(in_file(key, file));
        }
    }
    Ok(report)
}

fn in_file(key: String, file: File) -> FileReport {
    let File { path, statement_map, s: hits, fn_map, .. } = file;
    let functions = fn_map.into_iter().flat_map(BTreeMap::into_values);
    let functions = functions.filter_map(|Named { name, decl, loc }| {
        let start = decl?.start;
        let end_line = loc?.end?.line;
        Some(Function {
            name,
            line: start.line?,
            column: start.column,
            end_line,
            is_never_called: false,
        })
    });
    let statements = statement_map.into_iter().filter_map(|(id, Location { start, end })| {
        let hits = hits.get(&id)?.unwrap_or(0.0);
        Some(Statement {
            line: start.line?,
            column: start.column,
            end_line: end.and_then(|end| end.line),
            is_hit: hits > 0.0,
        })
    });
    FileReport {
        path: path.unwrap_or(key),
        statements: statements.collect(),
        functions: functions.collect(),
    }
}
