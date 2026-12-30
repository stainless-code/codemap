//! Whether the index holds the whole project. After `--files` in a project
//! without an index it holds only those.

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{meta, set_meta};
use codemap_project::Config;
use codemap_text::hash;
use indexmap::IndexSet;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use crate::changes::known_hashes;
use crate::read::read_text;

const STATE: &str = "index_coverage";
/// The names that a question asked for, when only the files with them were read.
const ANCHORS: &str = "index_coverage_anchors";
const FILES: &str = "index_coverage_files";
const INCLUDED: &str = "index_coverage_include_set";

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
#[schemars(rename = "IndexExtent")]
pub enum Extent {
    /// The whole project.
    Full,
    /// Only the files that somebody asked for.
    Partial,
}

/// How much of the project the index holds.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct IndexCoverage {
    pub coverage: Extent,
    pub indexed_files: u32,
    /// How many files the project has.
    pub include_set_files: u32,
    /// The names that somebody asked for, if only the files with them were read.
    pub anchors: Vec<String>,
}

impl IndexCoverage {
    pub fn read(db: &Connection) -> rusqlite::Result<Self> {
        let indexed_files = if db.table_exists(None, "files")? { count(db)? } else { 0 };
        if !is_partial(db)? {
            let anchors = Vec::new();
            return Ok(Self {
                coverage: Extent::Full,
                indexed_files,
                include_set_files: indexed_files,
                anchors,
            });
        }
        let covered = codemap_text::count(list(db, FILES)?.len());
        let included = meta(db, INCLUDED)?.and_then(|count| count.parse().ok());
        Ok(Self {
            coverage: Extent::Partial,
            indexed_files: covered,
            include_set_files: included.filter(|&count| count > 0).unwrap_or(covered),
            anchors: list(db, ANCHORS)?,
        })
    }

    pub fn is_partial(&self) -> bool {
        self.coverage == Extent::Partial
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

/// What an index that doesn't hold the whole project holds from now on, too.
/// `included` is how many files the project has.
pub(crate) fn add(
    db: &Connection,
    files: &[String],
    anchors: &[String],
    included: usize,
) -> rusqlite::Result<()> {
    let mut is_indexed = db.prepare("SELECT 1 FROM files WHERE path = ?")?;
    let mut held = Vec::new();
    for file in union(list(db, FILES)?, files) {
        if is_indexed.exists([&file])? {
            held.push(file);
        }
    }
    let to_json = |texts: Vec<String>| serde_json::Value::from(texts).to_string();
    set_meta(db, STATE, "partial")?;
    set_meta(db, ANCHORS, &to_json(union(list(db, ANCHORS)?, anchors)))?;
    set_meta(db, FILES, &to_json(held))?;
    set_meta(db, INCLUDED, &included.to_string())
}

fn union(known: Vec<String>, more: &[String]) -> Vec<String> {
    let all: IndexSet<String> = known.into_iter().chain(more.iter().cloned()).collect();
    all.into_iter().collect()
}

/// Those of `files` that a partial index doesn't hold, or if `config` is there,
/// not as they are now.
pub(crate) fn missing(
    db: &Connection,
    files: &[String],
    config: Option<&Config>,
) -> rusqlite::Result<Vec<String>> {
    let held: FxHashSet<String> = list(db, FILES)?.into_iter().collect();
    let hashes = known_hashes(db, files)?;
    let is_current = |config: &Config, file: &String| {
        let Some(known) = hashes.get(file) else { return false };
        // A file that takes too long has no hash, and isn't read again.
        known.is_empty()
            || read_text(&config.root.join(file)).is_ok_and(|(text, _)| hash(&text) == *known)
    };
    let has =
        |file: &String| held.contains(file) && config.is_none_or(|config| is_current(config, file));
    Ok(files.iter().filter(|file| !has(file)).cloned().collect())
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
