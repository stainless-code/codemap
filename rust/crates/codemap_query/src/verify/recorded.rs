use codemap_answers::Row;
use codemap_db::SCHEMA_VERSION;
use codemap_recipes::Identity;
use codemap_text::js;
use serde_json::Value;
use std::collections::BTreeMap;

use super::AGAIN;
use crate::signals::SURFACE_VERSION;

/// What [`crate::surface()`] wrote, as far as it takes to ask again.
#[derive(Debug)]
pub struct Surface {
    /// Nothing for SQL that somebody wrote.
    pub recipe_id: Option<String>,
    pub sql: String,
    pub(super) identity: Option<Identity>,
    /// All are texts.
    pub(super) params: Row,
    pub(super) param_order: Option<Vec<String>>,
    rows: Vec<RecordedRow>,
}

#[derive(Debug)]
struct RecordedRow {
    signal_id: String,
    evidence_hash: String,
    row_key: String,
}

impl Surface {
    /// Checks everything, because an agent may have written it. `called` is how
    /// a refusal names it.
    pub fn read(document: &Value, called: &str) -> Result<Self, String> {
        if !document.is_object() {
            return Err(format!("codemap: {called} is not a JSON object."));
        }
        let version = document.get("version");
        if !is_number(version, f64::from(SURFACE_VERSION)) {
            return Err(format!(
                "codemap: {called} has version {}; this build writes and reads version {SURFACE_VERSION}. {AGAIN}",
                describe(version)
            ));
        }
        let surface = Self::read_fields(document)
            .map_err(|problem| format!("codemap verify: decision surface {problem}"))?;
        let version = document["index"].get("schema_version");
        if !SCHEMA_VERSION.parse().is_ok_and(|expected| is_number(version, expected)) {
            return Err(format!(
                "codemap verify: decision surface was written for index schema {}, this build uses {SCHEMA_VERSION}. {AGAIN}",
                describe(version)
            ));
        }
        Ok(surface)
    }

    fn read_fields(document: &Value) -> Result<Self, String> {
        let recipe = document["recipe"].as_object().ok_or("has no `recipe`.")?;
        let recipe_id = match recipe.get("id") {
            Some(Value::String(id)) => Some(id.clone()),
            Some(Value::Null) => None,
            _ => return Err(
                "has no valid `recipe.id` (expected a string recipe id, or `null` for ad-hoc SQL)."
                    .to_owned(),
            ),
        };
        let sql = recipe.get("sql").and_then(Value::as_str);
        let sql = sql.filter(|sql| !js::trim(sql).is_empty());
        let sql = sql.ok_or("has no `recipe.sql` to re-run.")?.to_owned();
        let identity = match recipe.get("identity") {
            None | Some(Value::Null) => None,
            Some(identity) => Some(read_identity(identity).ok_or("`recipe.identity` must be null, an array of column names, or {\"except\": \"<column>\"}.")?),
        };
        let rows = document["rows"].as_array().ok_or("has no `rows` array.")?;
        let rows = rows.iter().enumerate().map(|(index, row)| {
            RecordedRow::read(row).ok_or_else(|| format!("row {index} is malformed (expected an object with string `signal_id`, `evidence_hash` and `row_key`, a `row` object and a `files` array)."))
        });
        let rows = rows.collect::<Result<_, _>>()?;
        let params = document["params"].as_object();
        let params = params
            .filter(|params| params.values().all(Value::is_string))
            .ok_or("`params` must be an object mapping parameter names to strings.")?
            .clone();
        let param_order = document
            .get("param_order")
            .map(|order| texts(order).ok_or("`param_order` must be an array of parameter names."))
            .transpose()?;
        Ok(Self { recipe_id, sql, identity, params, param_order, rows })
    }

    /// By name: the key of the row, and the hashes in order.
    pub(super) fn evidence(&self) -> BTreeMap<&str, (&str, Vec<&str>)> {
        let mut evidence: BTreeMap<&str, (&str, Vec<&str>)> = BTreeMap::new();
        for row in &self.rows {
            let (_, hashes) =
                evidence.entry(&row.signal_id).or_insert_with(|| (&row.row_key, Vec::new()));
            hashes.push(&row.evidence_hash);
        }
        for (_, hashes) in evidence.values_mut() {
            hashes.sort_unstable();
        }
        evidence
    }
}

impl RecordedRow {
    fn read(row: &Value) -> Option<Self> {
        let text = |field: &str| row[field].as_str().map(str::to_owned);
        let has_files = row["files"].as_array()?.iter().all(|file| {
            let hash = file.get("content_hash");
            file["path"].is_string() && hash.is_some_and(|hash| hash.is_null() || hash.is_string())
        });
        (has_files && row["row"].is_object()).then_some(Self {
            signal_id: text("signal_id")?,
            evidence_hash: text("evidence_hash")?,
            row_key: text("row_key")?,
        })
    }
}

fn read_identity(identity: &Value) -> Option<Identity> {
    match identity.get("except") {
        Some(column) => {
            column.as_str().map(|column| Identity::AllExcept { except: column.to_owned() })
        }
        None => texts(identity).map(Identity::Columns),
    }
}

fn texts(list: &Value) -> Option<Vec<String>> {
    list.as_array()?.iter().map(|text| text.as_str().map(str::to_owned)).collect()
}

fn is_number(value: Option<&Value>, expected: f64) -> bool {
    value.and_then(Value::as_f64).is_some_and(|number| number.to_bits() == expected.to_bits())
}

fn describe(version: Option<&Value>) -> String {
    match version {
        None => "undefined".to_owned(),
        Some(Value::Object(_) | Value::Array(_)) => "(not a number)".to_owned(),
        Some(Value::String(version)) => version.clone(),
        Some(version) => js::stringify(version),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn document() -> Value {
        json!({
            "version": 1,
            "recipe": { "id": "r", "sql": "SELECT 1", "identity": { "except": "x" } },
            "params": { "a": "1" },
            "param_order": ["a"],
            "index": { "schema_version": SCHEMA_VERSION.parse::<u32>().unwrap() },
            "rows": [{
                "signal_id": "s", "evidence_hash": "e", "row_key": "{}", "row": {},
                "files": [{ "path": "a.ts", "content_hash": null }]
            }]
        })
    }

    #[test]
    fn reads_what_was_written() {
        let surface = Surface::read(&document(), "decision surface").unwrap();
        assert_eq!(surface.identity, Some(Identity::AllExcept { except: "x".to_owned() }));
        assert_eq!(surface.evidence()["s"], ("{}", vec!["e"]));
    }

    #[test]
    fn says_what_is_wrong() {
        for (place, value, expected) in [
            ("/version", json!(2), "has version 2;"),
            ("/version", json!([1]), "has version (not a number);"),
            ("/recipe", json!([]), "has no `recipe`."),
            ("/recipe/id", json!(1), "has no valid `recipe.id`"),
            ("/recipe/sql", json!(" \n"), "has no `recipe.sql`"),
            ("/recipe/identity", json!([1]), "`recipe.identity` must be"),
            ("/recipe/identity", json!({ "except": 1 }), "`recipe.identity` must be"),
            ("/rows", json!({}), "has no `rows` array."),
            ("/rows/0", json!([]), "row 0 is malformed"),
            ("/rows/0/row_key", json!(null), "row 0 is malformed"),
            ("/rows/0/row", json!([]), "row 0 is malformed"),
            ("/rows/0/files/0", json!({ "path": "a.ts" }), "row 0 is malformed"),
            ("/params", json!([]), "`params` must be"),
            ("/params/a", json!(1), "`params` must be"),
            ("/param_order", json!("a"), "`param_order` must be"),
            ("/index", json!(null), "was written for index schema undefined,"),
            ("/index/schema_version", json!(1), "was written for index schema 1,"),
        ] {
            let mut document = document();
            *document.pointer_mut(place).unwrap() = value;
            let problem = Surface::read(&document, "decision surface").unwrap_err();
            assert!(problem.contains(expected), "{place}: {problem}");
        }
    }
}
