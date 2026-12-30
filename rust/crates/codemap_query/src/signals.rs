//! Names for rows that an agent can cite, and that somebody can check later:
//! `signal_id` says which row, `evidence_hash` what it said.

use std::sync::LazyLock;

use codemap_answers::Row;
use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_recipes::{Identity, Param, Resolved, is_list_limit};
use codemap_text::js;
use regex::Regex;
use rustc_hash::FxHashMap;
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::row_key::{is_id, is_position, row_key};

/// Of the file that `--surface` writes, and part of each name.
pub const SURFACE_VERSION: u32 = 1;

const VOLATILE: [&str; 2] = ["mtime", "run_count"];
const NOT_CITED: [&str; 5] = ["signal_id", "evidence_hash", "row_key", "if_hash", "actions"];

/// What asked for the rows. The same question gives the same names.
#[derive(Clone, Debug)]
pub struct Asked<'a> {
    pub recipe: Option<&'a str>,
    pub sql: &'a str,
    /// From [`params_as_text`].
    pub params: &'a Row,
}

/// The parameters of a run by name, all as texts and in order.
pub fn params_as_text(params: &[Param], values: &Resolved) -> Row {
    let texts = values.by_name(params).into_iter().map(|(name, value)| {
        let text = value.as_str().map_or_else(|| js::stringify(&value), str::to_owned);
        (name, text.into())
    });
    let mut texts: Vec<(String, Value)> = texts.collect();
    texts.sort_by(|(a, _), (b, _)| js::compare(a, b));
    texts.into_iter().collect()
}

impl Asked<'_> {
    pub fn signal_id(&self, row_key: &str) -> String {
        let recipe =
            self.recipe.map_or_else(|| format!("sql:{}", hash(js::trim(self.sql))), str::to_owned);
        let params = self.params.iter().filter(|(name, _)| !is_list_limit(name));
        let params: Row = params.map(|(name, value)| (name.clone(), value.clone())).collect();
        let named = json!({
            "v": SURFACE_VERSION, "recipe": recipe, "params": params, "row_key": row_key
        });
        format!("sig_{}", &hash(&stable(&named))[..32])
    }

    /// Adds `signal_id` and `evidence_hash` to each row.
    pub fn add_signals(
        &self,
        rows: &mut [Row],
        identity: Option<&Identity>,
        files: &mut FileHashes,
    ) -> Result<(), String> {
        for row in rows {
            let id = self.signal_id(&row_key(row, identity)?);
            let evidence = evidence_hash(row, files).map_err(|error| error.to_string())?;
            row.insert("signal_id".to_owned(), id.into());
            row.insert("evidence_hash".to_owned(), evidence.into());
        }
        Ok(())
    }
}

pub fn evidence_hash(row: &Row, files: &mut FileHashes) -> rusqlite::Result<String> {
    let cited = row.iter().filter(|(column, value)| {
        let lower = column.to_lowercase();
        let is_volatile =
            lower.ends_with("_at") || VOLATILE.contains(&&*lower) || lower == "last_modified";
        !is_volatile
            && !NOT_CITED.contains(&&*lower)
            && !is_position(column)
            && !is_id(column, value)
    });
    let cited: Row = cited.map(|(column, value)| (column.clone(), value.clone())).collect();
    let files = files.of(row)?;
    Ok(hash(&stable(&json!({ "v": SURFACE_VERSION, "row": cited, "files": files }))))
}

/// A file that a row names.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct CitedFile {
    path: String,
    /// `null` if the index doesn't have it.
    content_hash: Option<String>,
}

/// The hashes of the files that rows name, from the index.
pub struct FileHashes<'db> {
    db: &'db Connection,
    known: FxHashMap<String, Option<String>>,
}

impl<'db> FileHashes<'db> {
    pub fn new(db: &'db Connection) -> Self {
        Self { db, known: FxHashMap::default() }
    }

    /// In the order of the paths.
    pub fn of(&mut self, row: &Row) -> rusqlite::Result<Vec<CitedFile>> {
        static FILE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new("(?i)^(?:file|path|.*_file_path|.*_path)$").expect("a valid pattern")
        });
        let named = row.iter().filter(|(column, _)| FILE.is_match(column));
        let mut paths: Vec<&str> =
            named.filter_map(|(_, path)| path.as_str()).filter(|path| !path.is_empty()).collect();
        paths.sort_by(|a, b| js::compare(a, b));
        paths.dedup();
        let mut files = Vec::new();
        for path in paths {
            if !self.known.contains_key(path) {
                let hash = self
                    .db
                    .prepare_cached("SELECT content_hash FROM files WHERE path = ?")?
                    .query_row([path], |row| row.get(0))
                    .optional()?;
                self.known.insert(path.to_owned(), hash);
            }
            files.push(CitedFile { path: path.to_owned(), content_hash: self.known[path].clone() });
        }
        Ok(files)
    }
}

/// JSON with the keys in order, so that the same value has the same hash.
fn stable(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            format!("[{}]", items.iter().map(stable).collect::<Vec<_>>().join(","))
        }
        Value::Object(fields) => {
            let mut fields: Vec<(&String, &Value)> = fields.iter().collect();
            fields.sort_by(|(a, _), (b, _)| js::compare(a, b));
            let fields = fields
                .into_iter()
                .map(|(key, value)| format!("{}:{}", Value::from(key.as_str()), stable(value)));
            format!("{{{}}}", fields.collect::<Vec<_>>().join(","))
        }
        value => js::stringify(value),
    }
}

pub(crate) fn hash(text: &str) -> String {
    use std::fmt::Write;
    let mut hash = String::new();
    for byte in Sha256::digest(text) {
        write!(hash, "{byte:02x}").expect("a text takes everything");
    }
    hash
}
