//! What makes a row the same one after an edit: all that isn't a position or a
//! number in the index.

use std::sync::LazyLock;

use codemap_answers::{Rows, value_as_json};
use codemap_db::rusqlite::types::Value;
use codemap_recipes::Identity;
use codemap_text::js;
use regex::Regex;

const NAME: &str = "row_key";

/// Adds the column `row_key`.
pub fn add_row_keys(rows: &mut Rows, identity: Option<&Identity>) -> Result<(), String> {
    let keys = rows.rows.iter().map(|row| row_key(&rows.columns, row, identity));
    let keys: Vec<String> = keys.collect::<Result<_, _>>()?;
    let place = rows.columns.iter().position(|name| name == NAME);
    if place.is_none() {
        rows.columns.push(NAME.to_owned());
    }
    for (row, key) in rows.rows.iter_mut().zip(keys) {
        match place {
            Some(place) => row[place] = Value::Text(key),
            None => row.push(Value::Text(key)),
        }
    }
    Ok(())
}

pub fn row_key(
    columns: &[String],
    row: &[Value],
    identity: Option<&Identity>,
) -> Result<String, String> {
    /// Functions without a name are numbered in each file.
    static NUMBER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(\$anon|\$member)_[0-9]+").expect("a valid pattern"));
    let mut places: Vec<usize> = Vec::new();
    if let Some(Identity::Columns(names)) = identity {
        for name in names {
            let place = columns.iter().position(|column| column == name).ok_or_else(|| {
                format!(
                    "The query result has no column \"{name}\", but the recipe's `identity:` or `measure:` names it."
                )
            })?;
            places.push(place);
        }
    } else {
        let is_left_out =
            |name: &str| matches!(identity, Some(Identity::AllExcept(except)) if except == name);
        places.extend((0..columns.len()).filter(|place| {
            let name = &columns[*place];
            !is_left_out(name) && !is_position(name) && !is_id(name, &row[*place])
        }));
        places.sort_by(|a, b| js::compare(&columns[*a], &columns[*b]));
    }
    let fields = places.iter().map(|place| {
        let name = serde_json::Value::from(columns[*place].as_str());
        format!("{name}:{}", value_as_json(&row[*place]))
    });
    let key = format!("{{{}}}", fields.collect::<Vec<_>>().join(","));
    Ok(NUMBER.replace_all(&key, "$1").into_owned())
}

pub(crate) fn is_position(column: &str) -> bool {
    static POSITION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:.*_)?(?:line(?:_start|_end|_number|_no)?|column(?:_.*)?|col(?:_start|_end|_number|_no)?)$")
            .expect("a valid pattern")
    });
    POSITION.is_match(column)
}

pub(crate) fn is_id(column: &str, value: &Value) -> bool {
    let column = column.to_ascii_lowercase();
    let is_whole = match value {
        Value::Integer(_) => true,
        Value::Real(number) => number.fract() == 0.0,
        _ => false,
    };
    is_whole && (column == "id" || column.len() > 3 && column.ends_with("_id"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn leaves_out_what_moves() {
        let columns = ["name", "line_start", "file_path", "symbol_id", "head_column", "id"];
        let columns = columns.map(str::to_owned);
        let text = |text: &str| Value::Text(text.to_owned());
        let row = [
            text("$anon_12"),
            Value::Integer(3),
            text("a.ts"),
            Value::Integer(9),
            Value::Integer(1),
            text("x"),
        ];
        let key = |identity| row_key(&columns, &row, identity).unwrap();
        assert_eq!(key(None), r#"{"file_path":"a.ts","id":"x","name":"$anon"}"#);
        let except = Identity::AllExcept("id".to_owned());
        assert_eq!(key(Some(&except)), r#"{"file_path":"a.ts","name":"$anon"}"#);
        let own = Identity::Columns(vec!["name".to_owned(), "line_start".to_owned()]);
        assert_eq!(key(Some(&own)), r#"{"name":"$anon","line_start":3}"#);
    }
}
