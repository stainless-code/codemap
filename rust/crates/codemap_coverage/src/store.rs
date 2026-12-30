use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use codemap_db::rusqlite::{self, Connection, OptionalExtension, Transaction, TransactionBehavior};
use codemap_db::set_meta;
use codemap_project::paths;

use crate::report::{FileReport, Function, Report, Statement};
use crate::sources::Source;
use crate::{Counts, Format, Skipped, Summary, url};

/// A clone or an archive writes the report and the code at once.
const SAME_TIME: Duration = Duration::from_secs(1);

/// The name of the row for the code outside of all functions.
const MODULE: &str = "<module>";

pub(crate) fn store(
    db: &mut Connection,
    root: &Path,
    report: &Report,
    format: Format,
    source: &Source,
) -> rusqlite::Result<Summary> {
    let db = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let Matched { files, unmatched, outside } = Matched::of(&db, root, report)?;
    let mut symbols = 0;
    for (path, reports) in &files {
        db.prepare_cached("DELETE FROM coverage WHERE file_path = ?")?.execute([path])?;
        let functions = functions(&db, path, reports)?;
        let counts = count(&functions, reports.iter().flat_map(|report| &report.statements));
        symbols += counts.keys().filter(|(name, _)| *name != MODULE).count();
        for ((name, line_start), Count { hit, total }) in counts {
            db.prepare_cached(
                "INSERT INTO coverage
                   (file_path, name, line_start, coverage_pct, hit_statements, total_statements)
                 VALUES (?, ?, ?, ?, ?, ?)",
            )?
            .execute((
                path,
                name,
                line_start,
                f64::from(hit) / f64::from(total) * 100.0,
                hit,
                total,
            ))?;
        }
    }
    let pruned_orphans =
        db.execute("DELETE FROM coverage WHERE file_path NOT IN (SELECT path FROM files)", [])?;
    let now = SystemTime::now();
    let written = source.time().unwrap_or(now);
    set_meta(&db, "coverage_last_ingested_at", &milliseconds(now))?;
    set_meta(&db, "coverage_measured_at", &milliseconds(written))?;
    set_meta(&db, "coverage_last_ingested_path", &source.path().to_string_lossy())?;
    set_meta(&db, "coverage_last_ingested_format", format.name())?;
    db.commit()?;
    let has_changed = |path: &&String| {
        let changed = fs::metadata(root.join(path)).and_then(|file| file.modified());
        changed.is_ok_and(|changed| changed > written + SAME_TIME)
    };
    Ok(Summary {
        ingested: Counts { symbols, files: files.len() },
        skipped: Skipped {
            unmatched_files: unmatched.len(),
            outside_root: outside.len(),
            compiled_files: report.compiled.len(),
        },
        changed_files: files.keys().filter(has_changed).cloned().collect(),
        pruned_orphans,
        format,
        source: source.path().to_owned(),
    })
}

fn milliseconds(time: SystemTime) -> String {
    time.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis().to_string()
}

/// The files of a report, as they are written there or in the index.
struct Matched<'a> {
    files: BTreeMap<String, Vec<&'a FileReport>>,
    unmatched: BTreeSet<&'a str>,
    /// Some of those that are unmatched.
    outside: BTreeSet<&'a str>,
}

impl<'a> Matched<'a> {
    fn of(db: &Transaction, root: &Path, report: &'a Report) -> rusqlite::Result<Self> {
        let mut files: BTreeMap<String, Vec<&FileReport>> = BTreeMap::new();
        let mut outside: BTreeSet<&str> = report.refused.iter().map(String::as_str).collect();
        let mut unmatched = outside.clone();
        let mut known = db.prepare("SELECT 1 FROM files WHERE path = ?")?;
        for file in report.files.iter().filter(|file| !file.statements.is_empty()) {
            let path = paths::in_project(root, &as_path(&file.path));
            if path == ".." || path.starts_with("../") {
                outside.insert(&file.path);
                unmatched.insert(&file.path);
            } else if known.query_row([&path], |_| Ok(())).optional()?.is_some() {
                files.entry(path).or_default().push(file);
            } else {
                unmatched.insert(&file.path);
            }
        }
        Ok(Self { files, unmatched, outside })
    }
}

/// Some reports have URLs, and some those of Windows on another system.
fn as_path(written: &str) -> Cow<'_, str> {
    let written: Cow<'_, str> =
        if written.contains('/') { written.into() } else { written.replace('\\', "/").into() };
    // Tools that take a URL for a path put a folder before it: `src\file:\C:\a.ts`.
    let path = written
        .split_once("file:/")
        .and_then(|(_, path)| url::to_path(&format!("file:///{}", path.trim_start_matches('/'))));
    path.map_or(written, |path| path.to_string_lossy().into_owned().into())
}

/// A function of the index.
struct Own<'a> {
    name: String,
    line_start: i64,
    line_end: i64,
    /// The same one in the report.
    reported: Option<&'a Function>,
}

fn functions<'a>(
    db: &Transaction,
    path: &str,
    reports: &[&'a FileReport],
) -> rusqlite::Result<Vec<Own<'a>>> {
    let mut reported: Vec<&Function> =
        reports.iter().flat_map(|report| &report.functions).collect();
    reported.sort_by_key(|function| (function.line, function.column.unwrap_or(0)));
    db.prepare_cached(
        "SELECT name, line_start, line_end FROM symbols
         WHERE file_path = ? AND body_line_count IS NOT NULL ORDER BY line_start, id",
    )?
    .query_map([path], |row| {
        let mut own = Own {
            name: row.get(0)?,
            line_start: row.get(1)?,
            line_end: row.get(2)?,
            reported: None,
        };
        own.reported = own.find(&reported);
        Ok(own)
    })?
    .collect()
}

impl Own<'_> {
    /// `reported` is in the order of the code. The names of a report are often
    /// made up, such as `(anonymous_3)`, so the place counts too.
    fn find<'a>(&self, reported: &[&'a Function]) -> Option<&'a Function> {
        let from = reported.partition_point(|function| function.line < self.line_start);
        let to = reported.partition_point(|function| function.line <= self.line_end);
        let mut inside = reported[from..to.max(from)]
            .iter()
            .filter(|function| function.end_line.is_none_or(|line| line == self.line_end));
        let first = inside.clone().next();
        inside.find(|function| function.name == self.name).or(first).copied()
    }
}

#[derive(Default)]
struct Count {
    hit: u32,
    total: u32,
}

/// Each statement counts for the innermost function around it.
fn count<'a>(
    functions: &'a [Own],
    statements: impl Iterator<Item = &'a Statement>,
) -> BTreeMap<(&'a str, i64), Count> {
    let mut counts: BTreeMap<(&str, i64), Count> = BTreeMap::new();
    for statement in statements {
        let started = functions.partition_point(|own| own.line_start <= statement.line);
        let around = functions[..started].iter().filter(|own| {
            own.line_end >= statement.line
                && !own.reported.is_some_and(|function| statement.creates(function))
        });
        let owner = around.min_by_key(|own| own.line_end - own.line_start);
        let key = owner.map_or((MODULE, 0), |own| (own.name.as_str(), own.line_start));
        let is_never_called =
            owner.and_then(|own| own.reported).is_some_and(|function| function.is_never_called);
        let count = counts.entry(key).or_default();
        count.total += 1;
        count.hit += u32::from(statement.is_hit && !is_never_called);
    }
    counts
}
