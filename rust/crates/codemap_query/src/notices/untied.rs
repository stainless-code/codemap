//! Uses that `find-symbol-references` can't see.

use codemap_answers::Rows;
use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection};
use codemap_impact::{ListedUses, Problem, untied_uses_note};
use codemap_text::js;
use rustc_hash::FxHashSet;

use super::first_files;
use crate::Question;

pub(super) fn uses(question: &Question, db: &Connection) -> Result<Option<String>, Problem> {
    if question.bundled_id() != "find-symbol-references" {
        return Ok(None);
    }
    let (name, file) = (question.text("name"), question.text("file_path"));
    let definitions = db
        .prepare(
            "SELECT file_path, parent_name IS NOT NULL
               OR kind IN ('method', 'getter', 'setter', 'property')
             FROM symbols WHERE name = ?1 ORDER BY file_path",
        )?
        .query_map([name], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<Vec<(String, bool)>>>()?;
    let mut in_file = definitions.iter().filter(|(path, _)| path == file).peekable();
    if in_file.peek().is_none() {
        let mut others: Vec<String> = definitions.into_iter().map(|(path, _)| path).collect();
        others.dedup();
        let defined = if others.is_empty() {
            String::new()
        } else {
            format!(" Defined in: {}.", first_files(&others))
        };
        return Ok(Some(format!("{file} defines no `{name}`, so this list is empty.{defined}")));
    }
    let is_member = in_file.any(|(_, is_member)| *is_member);
    let path_prefix = question.text("path_prefix");
    let places = uses_with(question, db, &[("row_limit", Value::Integer(-1))])?;
    if places.is_empty() && !path_prefix.is_empty() {
        let everywhere =
            [("row_limit", Value::Integer(-1)), ("path_prefix", Value::Text(String::new()))];
        let uses = match uses_with(question, db, &everywhere)?.len() {
            0 => None,
            1 => Some("1 use".to_owned()),
            many => Some(format!("{} uses", js::with_commas(many))),
        };
        if let Some(uses) = uses {
            return Ok(Some(format!(
                "No file under {path_prefix} uses `{name}` of {file}. Without `path_prefix` this list has {uses}."
            )));
        }
    }
    let places = places.into_iter().collect::<FxHashSet<_>>();
    untied_uses_note(db, ListedUses { name, file, is_member, path_prefix, places: &places })
}

/// The places in the list if some parameters had another value.
fn uses_with(
    question: &Question,
    db: &Connection,
    changed: &[(&str, Value)],
) -> rusqlite::Result<Vec<String>> {
    let mut values = question.values.to_vec();
    let params = question.recipe.map_or_default(codemap_recipes::Recipe::params);
    for (value, param) in values.iter_mut().zip(params) {
        if let Some((_, new)) = changed.iter().find(|(name, _)| *name == param.name) {
            *value = new.clone();
        }
    }
    let list = js::trim(question.sql);
    let list = list.strip_suffix(';').unwrap_or(list);
    let sql = format!("SELECT file_path || ':' || line_start FROM ({list}\n)");
    let places = Rows::read(db, &sql, &values)?.rows.into_iter().flatten();
    Ok(places
        .filter_map(|place| match place {
            Value::Text(place) => Some(place),
            _ => None,
        })
        .collect())
}
