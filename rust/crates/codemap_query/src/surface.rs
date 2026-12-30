//! `--surface`: a file with the rows of an answer, that `codemap verify` can
//! check later.

use std::path::Path;
use std::{fs, io, process};

use codemap_answers::{Row, RowSchema, errors};
use codemap_db::SCHEMA_VERSION;
use codemap_db::rusqlite::Connection;
use codemap_recipes::{Identity, Recipe};
use codemap_text::js;
use schemars::JsonSchema;
use serde::Serialize;

use crate::row_key::row_key;
use crate::signals::{Asked, CitedFile, FileHashes, SURFACE_VERSION, evidence_hash};

/// Rows that somebody can cite, and `codemap verify` can check later.
#[derive(Debug, JsonSchema, Serialize)]
pub struct DecisionSurface<'a> {
    /// Of this format.
    pub version: u32,
    recipe: SurfaceSource<'a>,
    /// All as texts.
    #[schemars(with = "std::collections::BTreeMap<String, String>")]
    params: &'a Row,
    param_order: Vec<&'a str>,
    index: SurfaceIndex<'a>,
    row_count: usize,
    rows: Vec<Signal<'a>>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct SurfaceSource<'a> {
    /// `null` for SQL that somebody wrote.
    id: Option<&'a str>,
    sql: &'a str,
    identity: Option<&'a Identity>,
}

/// The index that the rows come from.
#[derive(Debug, JsonSchema, Serialize)]
struct SurfaceIndex<'a> {
    /// The one that is checked out.
    commit: &'a str,
    last_indexed_commit: Option<String>,
    schema_version: Option<u32>,
    fingerprint: Option<String>,
}

#[derive(Debug, JsonSchema, Serialize)]
struct Signal<'a> {
    /// To cite the row.
    #[serde(rename = "signal_id")]
    id: String,
    /// Changes when the row or its files say something else.
    evidence_hash: String,
    row_key: String,
    #[schemars(with = "RowSchema")]
    row: &'a Row,
    files: Vec<CitedFile>,
}

/// The content of the file. `commit` is the one that is checked out.
pub fn surface<'a>(
    db: &Connection,
    asked: &Asked<'a>,
    recipe: Option<&'a Recipe>,
    rows: &'a [Row],
    commit: &'a str,
) -> Result<DecisionSurface<'a>, String> {
    let identity = recipe.and_then(|recipe| recipe.identity.as_ref());
    let mut files = FileHashes::new(db);
    let signals = rows.iter().map(|row| {
        let key = row_key(row, identity)?;
        let explain = |error| errors::message(&error);
        Ok(Signal {
            id: asked.signal_id(&key),
            evidence_hash: evidence_hash(row, &mut files).map_err(explain)?,
            row_key: key,
            row,
            files: files.of(row).map_err(explain)?,
        })
    });
    let signals = signals.collect::<Result<Vec<_>, String>>()?;
    let meta = |key| codemap_db::meta(db, key).map_err(|error| errors::message(&error));
    let params = recipe.map_or_default(Recipe::params);
    Ok(DecisionSurface {
        version: SURFACE_VERSION,
        recipe: SurfaceSource { id: recipe.map(|recipe| &*recipe.id), sql: asked.sql, identity },
        params: asked.params,
        param_order: params.iter().map(|param| &*param.name).collect(),
        index: SurfaceIndex {
            commit,
            last_indexed_commit: meta("last_indexed_commit")?,
            schema_version: SCHEMA_VERSION.parse().ok(),
            fingerprint: meta("index_fingerprint")?,
        },
        row_count: rows.len(),
        rows: signals,
    })
}

/// Writes a new file beside it and renames that one, so that nobody reads half
/// a file.
pub fn write_surface(path: &Path, surface: &DecisionSurface) -> io::Result<()> {
    let folder = path.parent().filter(|folder| !folder.as_os_str().is_empty());
    let folder = folder.unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(folder)?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let new = folder.join(format!(".{name}.{}.tmp", process::id()));
    fs::write(&new, js::stringify_pretty(surface) + "\n")
        .and_then(|()| fs::rename(&new, path))
        .inspect_err(|_| drop(fs::remove_file(&new)))
}
