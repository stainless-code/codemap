//! What makes a row the same one after an edit: all that isn't a position or a
//! number in the index.

use std::sync::LazyLock;

use codemap_answers::Row;
use codemap_recipes::Identity;
use codemap_text::js;
use regex::Regex;
use serde_json::Value;

/// Adds the column `row_key`.
pub fn add_row_keys(rows: &mut [Row], identity: Option<&Identity>) -> Result<(), String> {
    for row in rows {
        let key = row_key(row, identity)?;
        row.insert("row_key".to_owned(), key.into());
    }
    Ok(())
}

pub fn row_key(row: &Row, identity: Option<&Identity>) -> Result<String, String> {
    /// Functions without a name are numbered in each file.
    static NUMBER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(\$anon|\$member)_[0-9]+").expect("a valid pattern"));
    let own;
    let columns = match identity {
        Some(Identity::Columns(columns)) => columns,
        other => {
            let except = match other {
                Some(Identity::AllExcept { except }) => Some(except),
                _ => None,
            };
            own = default_columns(row, except.map(String::as_str));
            &own
        }
    };
    let mut fields = Row::new();
    for column in columns {
        let value = row.get(column).ok_or_else(|| {
            format!(
                "The query result has no column \"{column}\", but the recipe's `identity:` or `measure:` names it."
            )
        })?;
        fields.insert(column.clone(), value.clone());
    }
    let key = js::stringify(&fields);
    Ok(NUMBER.replace_all(&key, "$1").into_owned())
}

fn default_columns(row: &Row, except: Option<&str>) -> Vec<String> {
    let is_counted = |(column, value): &(&String, &Value)| {
        except != Some(column) && !is_position(column) && !is_id(column, value)
    };
    let mut columns: Vec<String> =
        row.iter().filter(is_counted).map(|(column, _)| column.clone()).collect();
    columns.sort_by(|a, b| js::compare(a, b));
    columns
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
    let is_name = column == "id" || column.len() > 3 && column.ends_with("_id");
    is_name && value.as_f64().is_some_and(|number| number.fract() == 0.0)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn leaves_out_what_moves() {
        let row = json!({
            "name": "$anon_12", "line_start": 3, "file_path": "a.ts",
            "symbol_id": 9, "head_column": 1, "id": "x"
        });
        let key = |identity| row_key(row.as_object().unwrap(), identity).unwrap();
        assert_eq!(key(None), r#"{"file_path":"a.ts","id":"x","name":"$anon"}"#);
        let except = Identity::AllExcept { except: "id".to_owned() };
        assert_eq!(key(Some(&except)), r#"{"file_path":"a.ts","name":"$anon"}"#);
        let own = Identity::Columns(vec!["name".to_owned(), "line_start".to_owned()]);
        assert_eq!(key(Some(&own)), r#"{"name":"$anon","line_start":3}"#);
    }
}
