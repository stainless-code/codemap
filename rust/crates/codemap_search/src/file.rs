//! `file`: what the index knows about one file.

use codemap_answers::{Row, Rows};
use codemap_db::rusqlite::types::Value as Cell;
use codemap_db::rusqlite::{self, Connection};
use codemap_db::unfollowed::language_of;
use codemap_text::js;
use serde_json::{Value, json};

const FILE: &str = "SELECT path, language, line_count FROM files WHERE path = ?";
const SYMBOLS: &str = "SELECT name, kind, line_start, line_end, signature, is_exported,
                              is_default_export, parent_name, visibility, doc_comment
                       FROM symbols WHERE file_path = ? ORDER BY line_start";
const IMPORTS: &str = "SELECT source, resolved_path, specifiers, is_type_only, line_number
                       FROM imports WHERE file_path = ? ORDER BY line_number";
const EXPORTS: &str = "SELECT name, kind, is_default, re_export_source
                       FROM exports WHERE file_path = ? ORDER BY name";
const COVERAGE: &str = "SELECT name, line_start, coverage_pct, hit_statements, total_statements
                        FROM coverage WHERE file_path = ? ORDER BY line_start";

/// Its symbols, imports, exports and coverage. Nothing if the index doesn't
/// have the file. `path` counts from the project.
pub fn describe(db: &Connection, path: &str) -> rusqlite::Result<Option<Value>> {
    let read = |sql| Rows::read(db, sql, &[Cell::Text(path.to_owned())]);
    let Some(mut file) = read(FILE)?.to_objects().pop() else {
        return Ok(None);
    };
    let mut imports = read(IMPORTS)?.to_objects();
    for import in &mut imports {
        let specifiers = import["specifiers"].as_str().map(serde_json::from_str::<Value>);
        import["specifiers"] = specifiers.and_then(Result::ok).unwrap_or_else(|| json!([]));
        import["is_type_only"] = (import["is_type_only"] == 1).into();
    }
    file.insert("symbols".to_owned(), read(SYMBOLS)?.to_objects().into());
    file.insert("imports".to_owned(), imports.into());
    file.insert("exports".to_owned(), read(EXPORTS)?.to_objects().into());
    file.insert("coverage".to_owned(), sum_up(&read(COVERAGE)?.to_objects()));
    if let Some(language) = language_of(db, path)? {
        let note = format!(
            "Codemap reads what is in a {language} file, but doesn't follow its imports and names yet. So nothing here is `is_exported`, `exports` is empty, and no import has a `resolved_path`."
        );
        file.insert("note".to_owned(), note.into());
    }
    Ok(Some(file.into()))
}

/// `NULL` if nobody measured the file.
fn sum_up(coverage: &[Row]) -> Value {
    /// What isn't in a function.
    const MODULE: &str = "<module>";
    if coverage.is_empty() {
        return Value::Null;
    }
    let measured: Vec<(&Value, f64)> = coverage
        .iter()
        .filter_map(|row| Some((&row["name"], row["coverage_pct"].as_f64()?)))
        .collect();
    let sum: f64 = measured.iter().map(|(_, percent)| percent).sum();
    #[expect(clippy::cast_precision_loss, reason = "a file has fewer symbols")]
    let average =
        (!measured.is_empty()).then(|| (sum / measured.len() as f64 * 10.0).round() / 10.0);
    json!({
        "measured_symbols": measured.iter().filter(|(name, _)| **name != MODULE).count(),
        "avg_coverage_pct": average,
        "per_symbol": coverage,
    })
}

/// Why there is no answer. A server knows the file by this address.
pub fn unknown(path: &str) -> String {
    format!(
        "codemap: unknown file resource \"codemap://files/{}\".",
        js::encode_uri_component(path)
    )
}
