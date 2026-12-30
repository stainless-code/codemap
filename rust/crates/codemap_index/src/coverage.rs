//! Whether the index holds the whole project. After `--files` in a project
//! without an index it holds only those.

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{meta, set_meta};
use codemap_project::{Config, find_files};
use serde::Serialize;

const STATE: &str = "index_coverage";
/// The names that a question asked for, when only the files with them were read.
const ANCHORS: &str = "index_coverage_anchors";
const FILES: &str = "index_coverage_files";
const INCLUDED: &str = "index_coverage_include_set";

#[derive(Clone, Debug, Serialize)]
pub struct IndexCoverage {
    /// `full` or `partial`
    pub coverage: &'static str,
    pub indexed_files: u32,
    /// How many files the project has.
    pub include_set_files: u32,
    pub anchors: Vec<String>,
}

impl IndexCoverage {
    pub fn read(db: &Connection) -> rusqlite::Result<Self> {
        let indexed_files = if db.table_exists(None, "files")? { count(db)? } else { 0 };
        if !is_partial(db)? {
            let anchors = Vec::new();
            return Ok(Self {
                coverage: "full",
                indexed_files,
                include_set_files: indexed_files,
                anchors,
            });
        }
        let covered = codemap_text::count(list(db, FILES)?.len());
        let included = meta(db, INCLUDED)?.and_then(|count| count.parse().ok());
        Ok(Self {
            coverage: "partial",
            indexed_files: covered,
            include_set_files: included.filter(|&count| count > 0).unwrap_or(covered),
            anchors: list(db, ANCHORS)?,
        })
    }

    pub fn is_partial(&self) -> bool {
        self.coverage == "partial"
    }

    /// ` (scoped to run)`, or nothing.
    pub fn scope(&self) -> String {
        if self.anchors.is_empty() {
            String::new()
        } else {
            format!(" (scoped to {})", self.anchors.join(", "))
        }
    }
}

/// Nothing before the first run is complete.
pub(crate) fn state(db: &Connection) -> rusqlite::Result<Option<String>> {
    if db.table_exists(None, "meta")? { meta(db, STATE) } else { Ok(None) }
}

/// From now on the index holds only some files.
pub(crate) fn begin_partial(db: &Connection) -> rusqlite::Result<()> {
    set_meta(db, STATE, "partial")?;
    set_meta(db, ANCHORS, "[]")?;
    set_meta(db, FILES, "[]")
}

/// Adds files to those that the index holds.
pub(crate) fn add_partial(
    db: &Connection,
    config: &Config,
    paths: &[String],
) -> rusqlite::Result<()> {
    let mut files = list(db, FILES)?;
    for path in paths {
        if !files.contains(path) {
            files.push(path.clone());
        }
    }
    let mut is_indexed = db.prepare("SELECT 1 FROM files WHERE path = ?")?;
    let mut held = Vec::new();
    for file in files {
        if is_indexed.exists([&file])? {
            held.push(file);
        }
    }
    set_meta(db, FILES, &serde_json::Value::from(held).to_string())?;
    let included = find_files(config).map_or(0, |files| files.paths.len());
    set_meta(db, INCLUDED, &included.to_string())
}

fn is_partial(db: &Connection) -> rusqlite::Result<bool> {
    Ok(state(db)?.is_some_and(|state| state == "partial"))
}

fn count(db: &Connection) -> rusqlite::Result<u32> {
    db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))
}

fn list(db: &Connection, key: &str) -> rusqlite::Result<Vec<String>> {
    let stored = meta(db, key)?.unwrap_or_default();
    Ok(serde_json::from_str(&stored).unwrap_or_default())
}
