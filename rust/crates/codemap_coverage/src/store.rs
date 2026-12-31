use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use codemap_db::rusqlite::{self, Connection, Transaction, TransactionBehavior};
use codemap_db::set_meta;
use codemap_project::paths;

use crate::elsewhere::{Index, Start, is_relative, join, plain, without};
use crate::report::{FileReport, Function, Report, Statement};
use crate::sources::Source;
use crate::{Counts, Format, Prefix, Skipped, Summary};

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
    strip_prefix: Option<&str>,
) -> rusqlite::Result<Summary> {
    let db = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let matched = Matched::of(&Index::read(&db, root)?, root, report, source, strip_prefix);
    let Matched { files, unmatched, outside, counted_from, stripped_prefix, possible_prefixes } =
        matched;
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
        counted_from,
        stripped_prefix,
        possible_prefixes,
        format,
        source: source.path().to_owned(),
    })
}

fn milliseconds(time: SystemTime) -> String {
    time.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_millis().to_string()
}

/// The files of a report, as they are written there or in the index.
#[derive(Default)]
struct Matched<'a> {
    files: BTreeMap<String, Vec<&'a FileReport>>,
    unmatched: BTreeSet<&'a str>,
    /// Some of those that are unmatched.
    outside: BTreeSet<&'a str>,
    counted_from: String,
    stripped_prefix: Option<String>,
    possible_prefixes: Vec<Prefix>,
}

impl<'a> Matched<'a> {
    fn of(
        index: &Index,
        root: &Path,
        report: &'a Report,
        source: &Source,
        strip_prefix: Option<&str>,
    ) -> Self {
        let refused: BTreeSet<&str> = report.refused.iter().map(String::as_str).collect();
        let mut matched = Self { unmatched: refused.clone(), outside: refused, ..Self::default() };
        let reports = report.files.iter().filter(|file| !file.statements.is_empty());
        let mut reports: Vec<(&FileReport, Cow<str>)> =
            reports.map(|file| (file, plain(&file.path))).collect();
        if strip_prefix.is_none() {
            let written: Vec<&str> = reports.iter().map(|(_, written)| &**written).collect();
            let folder = index.folder_of_report(root, source.path(), &written);
            for (_, written) in reports.iter_mut().filter(|(_, written)| is_relative(written)) {
                if let Some(path) = join(&folder, written).filter(|_| !folder.is_empty()) {
                    *written = path.into();
                }
            }
            matched.counted_from = folder;
        }
        let mut elsewhere: Vec<(&FileReport, Cow<str>)> = Vec::new();
        let mut is_here = false;
        for (file, written) in reports {
            if strip_prefix.is_some_and(|prefix| without(&written, prefix).is_some()) {
                elsewhere.push((file, written));
                continue;
            }
            let path = paths::in_project(root, &written);
            if index.files.contains(&path) {
                is_here = true;
                matched.files.entry(path).or_default().push(file);
                continue;
            }
            matched.unmatched.insert(&file.path);
            if path == ".." || path.starts_with("../") {
                matched.outside.insert(&file.path);
            }
            if index.is_of_checkout(root, &written, &path) {
                is_here = true;
            } else {
                elsewhere.push((file, written));
            }
        }
        if let Some(prefix) = strip_prefix {
            matched.strip(prefix, index, &elsewhere);
            return matched;
        }
        // A relative path that nobody knows was deleted, or was never indexed.
        if is_here {
            elsewhere.retain(|(file, _)| matched.outside.contains(&*file.path));
        }
        let written: Vec<&str> = elsewhere.iter().map(|(_, written)| &**written).collect();
        match index.start_of(&written) {
            Start::Clear(only) if !is_here => matched.strip(&only.prefix, index, &elsewhere),
            Start::Clear(only) => matched.possible_prefixes.push(only),
            Start::Unclear(some) if !is_here || some.len() > 1 => matched.possible_prefixes = some,
            Start::Unclear(_) => {}
        }
        matched
    }

    fn strip(&mut self, prefix: &str, index: &Index, reports: &[(&'a FileReport, Cow<str>)]) {
        let rests: Vec<&str> =
            reports.iter().filter_map(|(_, written)| without(written, prefix)).collect();
        let is_top = index.is_top(&rests);
        for (file, written) in reports {
            let Some(rest) = without(written, prefix) else { continue };
            let own = index.own(rest, is_top);
            if let Some(path) = own.filter(|path| index.files.contains(*path)) {
                self.unmatched.remove(&*file.path);
                self.outside.remove(&*file.path);
                self.files.entry(path.to_owned()).or_default().push(file);
                continue;
            }
            self.unmatched.insert(&file.path);
            if own.is_none() {
                self.outside.insert(&file.path);
            } else {
                self.outside.remove(&*file.path);
            }
        }
        self.stripped_prefix = Some(prefix.to_owned());
    }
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
