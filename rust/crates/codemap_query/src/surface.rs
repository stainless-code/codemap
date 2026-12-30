//! `--surface`: a file with the rows of an answer, that `codemap verify` can
//! check later.

use std::path::Path;
use std::{fs, io, process};

use codemap_answers::{Row, errors};
use codemap_db::SCHEMA_VERSION;
use codemap_db::rusqlite::Connection;
use codemap_recipes::{Identity, Recipe};
use codemap_text::js;
use serde_json::{Value, json};

use crate::row_key::row_key;
use crate::signals::{Asked, FileHashes, SURFACE_VERSION, evidence_hash};

/// The content of the file. `commit` is the one that is checked out.
pub fn surface(
    db: &Connection,
    asked: &Asked,
    recipe: Option<&Recipe>,
    rows: &[Row],
    commit: &str,
) -> Result<Value, String> {
    let identity = recipe.and_then(|recipe| recipe.identity.as_ref());
    let mut files = FileHashes::new(db);
    let signals = rows.iter().map(|row| {
        let key = row_key(row, identity)?;
        let explain = |error| errors::message(&error);
        Ok(json!({
            "signal_id": asked.signal_id(&key),
            "evidence_hash": evidence_hash(row, &mut files).map_err(explain)?,
            "row_key": key,
            "row": row,
            "files": files.of(row).map_err(explain)?,
        }))
    });
    let signals: Vec<Value> = signals.collect::<Result<_, String>>()?;
    let meta = |key| codemap_db::meta(db, key).map_err(|error| errors::message(&error));
    let params = recipe.map_or_default(codemap_recipes::Recipe::params);
    Ok(json!({
        "version": SURFACE_VERSION,
        "recipe": {
            "id": recipe.map(|recipe| &recipe.id),
            "sql": asked.sql,
            "identity": identity.map(|identity| match identity {
                Identity::Columns(columns) => json!(columns),
                Identity::AllExcept(column) => json!({ "except": column }),
            }),
        },
        "params": asked.params,
        "param_order": params.iter().map(|param| &param.name).collect::<Vec<_>>(),
        "index": {
            "commit": commit,
            "last_indexed_commit": meta("last_indexed_commit")?,
            "schema_version": SCHEMA_VERSION.parse::<u32>().ok(),
            "fingerprint": meta("index_fingerprint")?,
        },
        "row_count": rows.len(),
        "rows": signals,
    }))
}

/// Writes a new file beside it and renames that one, so that nobody reads half
/// a file.
pub fn write_surface(path: &Path, surface: &Value) -> io::Result<()> {
    let folder = path.parent().filter(|folder| !folder.as_os_str().is_empty());
    let folder = folder.unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(folder)?;
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let new = folder.join(format!(".{name}.{}.tmp", process::id()));
    fs::write(&new, js::stringify_pretty(surface) + "\n")
        .and_then(|()| fs::rename(&new, path))
        .inspect_err(|_| drop(fs::remove_file(&new)))
}
