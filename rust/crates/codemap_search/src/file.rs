//! `file`: what the index knows about one file.

use codemap_coverage::OUTDATED_FILES;
use codemap_db::rusqlite::{self, Connection, OptionalExtension, Row};
use codemap_db::unfollowed::language_of;
use schemars::JsonSchema;
use serde::Serialize;

/// What the index knows about one file.
#[derive(Debug, JsonSchema, Serialize)]
pub struct FileAnswer {
    path: String,
    language: String,
    line_count: u32,
    symbols: Vec<FileSymbol>,
    imports: Vec<FileImport>,
    exports: Vec<FileExport>,
    /// `null` if nobody measured the file.
    coverage: Option<FileCoverage>,
    /// For a file of a language that codemap doesn't follow yet: what is missing.
    #[serde(skip_serializing_if = "Option::is_none")]
    note: Option<String>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct FileSymbol {
    name: String,
    kind: String,
    line_start: u32,
    line_end: u32,
    signature: String,
    is_exported: u8,
    is_default_export: u8,
    parent_name: Option<String>,
    visibility: Option<String>,
    doc_comment: Option<String>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct FileImport {
    source: String,
    /// `null` if it leads to no file of the project.
    resolved_path: Option<String>,
    /// The names in the import.
    specifiers: Vec<String>,
    is_type_only: bool,
    line_number: u32,
}

#[derive(Debug, JsonSchema, Serialize)]
struct FileExport {
    name: String,
    kind: String,
    is_default: u8,
    /// For `export { a } from "./b"`.
    re_export_source: Option<String>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct FileCoverage {
    /// The file has changed since then, so this may be about older code.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    is_outdated: bool,
    /// Without the code outside of functions.
    measured_symbols: usize,
    avg_coverage_pct: Option<f64>,
    per_symbol: Vec<SymbolCoverage>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct SymbolCoverage {
    /// `<module>` for the code outside of functions.
    name: String,
    line_start: u32,
    coverage_pct: Option<f64>,
    hit_statements: u32,
    total_statements: u32,
}

const FILE: &str = "SELECT language, line_count FROM files WHERE path = ?";
const SYMBOLS: &str = "SELECT name, kind, line_start, line_end, signature, is_exported,
                              is_default_export, parent_name, visibility, doc_comment
                       FROM symbols WHERE file_path = ? ORDER BY line_start";
const IMPORTS: &str = "SELECT source, resolved_path, specifiers, is_type_only, line_number
                       FROM imports WHERE file_path = ? ORDER BY line_number";
const EXPORTS: &str = "SELECT name, kind, is_default, re_export_source
                       FROM exports WHERE file_path = ? ORDER BY name";
const COVERAGE: &str = "SELECT name, line_start, coverage_pct, hit_statements, total_statements
                        FROM coverage WHERE file_path = ? ORDER BY line_start";

/// Nothing if the index doesn't have the file. `path` counts from the project.
pub fn describe(db: &Connection, path: &str) -> rusqlite::Result<Option<FileAnswer>> {
    let file = db.query_row(FILE, [path], |row| Ok((row.get(0)?, row.get(1)?))).optional()?;
    let Some((language, line_count)) = file else {
        return Ok(None);
    };
    let coverage = read(db, COVERAGE, path, |row| {
        Ok(SymbolCoverage {
            name: row.get(0)?,
            line_start: row.get(1)?,
            coverage_pct: row.get(2)?,
            hit_statements: row.get(3)?,
            total_statements: row.get(4)?,
        })
    })?;
    let is_outdated = db.prepare(&format!("{OUTDATED_FILES} AND path = ?"))?.exists([path])?;
    Ok(Some(FileAnswer {
        path: path.to_owned(),
        language,
        line_count,
        symbols: read(db, SYMBOLS, path, |row| {
            Ok(FileSymbol {
                name: row.get(0)?,
                kind: row.get(1)?,
                line_start: row.get(2)?,
                line_end: row.get(3)?,
                signature: row.get(4)?,
                is_exported: row.get(5)?,
                is_default_export: row.get(6)?,
                parent_name: row.get(7)?,
                visibility: row.get(8)?,
                doc_comment: row.get(9)?,
            })
        })?,
        imports: read(db, IMPORTS, path, |row| {
            let specifiers = row.get_ref(2)?.as_str()?;
            Ok(FileImport {
                source: row.get(0)?,
                resolved_path: row.get(1)?,
                specifiers: serde_json::from_str(specifiers).unwrap_or_default(),
                is_type_only: row.get(3)?,
                line_number: row.get(4)?,
            })
        })?,
        exports: read(db, EXPORTS, path, |row| {
            Ok(FileExport {
                name: row.get(0)?,
                kind: row.get(1)?,
                is_default: row.get(2)?,
                re_export_source: row.get(3)?,
            })
        })?,
        coverage: FileCoverage::of(coverage, is_outdated),
        note: language_of(db, path)?.map(|language| format!(
            "Codemap reads what is in a {language} file, but doesn't follow its imports and names yet. So nothing here is `is_exported`, `exports` is empty, and no import has a `resolved_path`."
        )),
    }))
}

fn read<T>(
    db: &Connection,
    sql: &str,
    path: &str,
    read: impl Fn(&Row) -> rusqlite::Result<T>,
) -> rusqlite::Result<Vec<T>> {
    db.prepare(sql)?.query_map([path], |row| read(row))?.collect()
}

impl FileCoverage {
    fn of(per_symbol: Vec<SymbolCoverage>, is_outdated: bool) -> Option<Self> {
        /// What isn't in a function.
        const MODULE: &str = "<module>";
        if per_symbol.is_empty() {
            return None;
        }
        let measured: Vec<(&str, f64)> =
            per_symbol.iter().filter_map(|one| Some((&*one.name, one.coverage_pct?))).collect();
        let sum: f64 = measured.iter().map(|(_, percent)| percent).sum();
        #[expect(clippy::cast_precision_loss, reason = "a file has fewer symbols")]
        let average =
            (!measured.is_empty()).then(|| (sum / measured.len() as f64 * 10.0).round() / 10.0);
        Some(Self {
            is_outdated,
            measured_symbols: measured.iter().filter(|(name, _)| *name != MODULE).count(),
            avg_coverage_pct: average,
            per_symbol,
        })
    }
}

/// Why there is no answer, and what may be meant. `typed` is what somebody wrote
/// for the path.
pub fn why_none(db: &Connection, path: &str, typed: &str) -> rusqlite::Result<String> {
    let mut paths = db.prepare("SELECT path FROM files ORDER BY path")?;
    let files: Vec<String> = paths.query_map([], |row| row.get(0))?.collect::<Result<_, _>>()?;
    let folder = match path.trim_end_matches('/') {
        "" => String::new(),
        folder => format!("{folder}/"),
    };
    if let Some(inside) = files.iter().find(|file| file.starts_with(&folder)) {
        return Ok(format!(
            "codemap file: `{typed}` is a folder. Name one file, such as `{inside}`."
        ));
    }
    let files: Vec<&str> = files.iter().map(String::as_str).collect();
    let near = codemap_text::near_pattern(path, &files);
    Ok(format!("codemap file: `{typed}` isn't in the index.{near}"))
}
