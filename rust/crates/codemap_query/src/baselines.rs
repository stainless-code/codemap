//! Saved answers, to compare with later. They are in the index, and a full run
//! keeps them.

use codemap_answers::{Row, Rows, errors};
use codemap_db::rusqlite::{self, Connection, OptionalExtension, params};
use codemap_recipes::Recipe;
use codemap_text::js;
use serde::Serialize;
use serde_json::Value;

use crate::diff::{Difference, diff_rows};
use crate::row_key::row_key;

/// What is known of a baseline without its rows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Baseline {
    pub name: String,
    pub recipe_id: Option<String>,
    pub row_count: usize,
    /// The commit that was checked out.
    pub git_ref: Option<String>,
    /// Milliseconds since 1970.
    pub created_at: i64,
}

/// Under the same name, the new one takes the place of the old one.
pub fn save_baseline(
    db: &Connection,
    baseline: &Baseline,
    sql: &str,
    rows: Vec<Row>,
) -> rusqlite::Result<()> {
    let Baseline { name, recipe_id, row_count, git_ref, created_at } = baseline;
    let rows = js::stringify(&rows.into_iter().collect());
    db.execute(
        "INSERT INTO query_baselines
           (name, recipe_id, sql, rows_json, row_count, git_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET recipe_id = excluded.recipe_id, sql = excluded.sql,
           rows_json = excluded.rows_json, row_count = excluded.row_count,
           git_ref = excluded.git_ref, created_at = excluded.created_at",
        params![name, recipe_id, sql, rows, i64::try_from(*row_count).ok(), git_ref, created_at],
    )?;
    Ok(())
}

/// The newest first.
pub fn list_baselines(db: &Connection) -> rusqlite::Result<Rows> {
    let sql = "SELECT name, recipe_id, row_count, git_ref, created_at
               FROM query_baselines ORDER BY created_at DESC, name";
    Rows::read(db, sql, &[])
}

/// Whether there was one with this name.
pub fn drop_baseline(db: &Connection, name: &str) -> rusqlite::Result<bool> {
    Ok(db.execute("DELETE FROM query_baselines WHERE name = ?", [name])? > 0)
}

/// What changed since the baseline.
pub fn compare_with_baseline(
    db: &Connection,
    name: &str,
    now: &[Row],
    recipe: Option<&Recipe>,
) -> Result<(Baseline, Difference), String> {
    let sql = "SELECT recipe_id, row_count, git_ref, created_at, rows_json
               FROM query_baselines WHERE name = ?";
    let found = db
        .query_row(sql, [name], |row| {
            let baseline = Baseline {
                name: name.to_owned(),
                recipe_id: row.get(0)?,
                row_count: usize::try_from(row.get::<_, i64>(1)?).unwrap_or_default(),
                git_ref: row.get(2)?,
                created_at: row.get(3)?,
            };
            Ok((baseline, row.get::<_, String>(4)?))
        })
        .optional()
        .map_err(|error| errors::message(&error))?;
    let (baseline, before) = found.ok_or_else(|| {
        format!("codemap: no baseline named \"{name}\". List saved baselines via `codemap query --baselines` or the `list_baselines` tool.")
    })?;
    let before: Vec<Row> = serde_json::from_str(&before).map_err(|_| {
        format!("codemap: baseline \"{name}\" has corrupt rows_json — drop and re-save.")
    })?;
    let identity = recipe.and_then(|recipe| recipe.identity.as_ref());
    let key = |row: &Row| match identity {
        Some(_) => row_key(row, identity),
        None => Ok(js::stringify(&Value::Object(row.clone()))),
    };
    let difference = diff_rows(&before, now, key).map_err(|problem| {
        let (of, option) = recipe.map_or_default(|Recipe { id, .. }| {
            (format!(" for recipe \"{id}\""), format!(" --recipe {id}"))
        });
        format!("codemap: baseline \"{name}\" cannot be compared with this build's row identity{of}: {problem} Save it again with `codemap query{option} --save-baseline={name}` and the same --params.")
    })?;
    Ok((baseline, difference))
}
