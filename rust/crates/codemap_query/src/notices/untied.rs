//! Uses that the list of `find-symbol-references` can miss.

use codemap_answers::Rows;
use codemap_db::rusqlite::Connection;
use codemap_db::rusqlite::types::Value;
use codemap_db::unfollowed::language_of;
use codemap_impact::{ListOfUses, Place, Problem, untied_uses};

use crate::Question;

pub(super) fn uses(question: &Question, db: &Connection) -> Result<Option<String>, Problem> {
    let Some(recipe) = question.recipe.filter(|recipe| !recipe.is_own) else {
        return Ok(None);
    };
    let is_unfollowed = language_of(db, question.text("file_path"))?.is_some();
    if recipe.id != "find-symbol-references" || is_unfollowed {
        return Ok(None);
    }
    let uses_below = |prefix: &str| {
        let mut values = question.values.to_vec();
        for (value, param) in values.iter_mut().zip(recipe.params()) {
            match &*param.name {
                "row_limit" => *value = Value::Integer(-1),
                "path_prefix" => *value = Value::Text(prefix.to_owned()),
                _ => {}
            }
        }
        let found = Rows::read(db, question.sql, &values)?;
        let column = |name| found.columns.iter().position(|column| column == name);
        let (file, line) = (column("file_path"), column("line_start"));
        let place = |row: &Vec<Value>| match (&row[file?], &row[line?]) {
            (Value::Text(file), Value::Integer(line)) => {
                Some(Place { file_path: file.clone(), line_start: u32::try_from(*line).ok()? })
            }
            _ => None,
        };
        Ok(found.rows.iter().filter_map(place).collect())
    };
    let list = ListOfUses {
        name: question.text("name"),
        file: question.text("file_path"),
        prefix: question.text("path_prefix"),
    };
    untied_uses(db, list, uses_below)
}
