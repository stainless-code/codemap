use std::fmt::Write;

use codemap_db::rusqlite::types::{Value, ValueRef};
use codemap_db::rusqlite::{self, Statement};
use codemap_text::js;

use super::table;

/// The rows of an answer, with the columns in the order of a JavaScript object.
pub(crate) struct Rows {
    /// The names, with the place of each in a row.
    columns: Vec<(String, usize)>,
    rows: Vec<Vec<Value>>,
}

impl Rows {
    pub(crate) fn read(statement: &mut Statement) -> rusqlite::Result<Self> {
        let names: Vec<String> = statement.column_names().map(str::to_owned).collect();
        let columns = in_order_of_an_object(&names);
        let rows = statement
            .query_map([], |row| {
                (0..names.len()).map(|index| Ok(owned(row.get_ref(index)?))).collect()
            })?
            .collect::<Result<_, _>>()?;
        Ok(Self { columns, rows })
    }

    /// As `JSON.stringify` writes it.
    pub(crate) fn to_json(&self) -> String {
        let mut json = "[".to_owned();
        for (index, row) in self.rows.iter().enumerate() {
            json.push_str(if index == 0 { "{" } else { ",{" });
            for (at, (name, place)) in self.columns.iter().enumerate() {
                let comma = if at == 0 { "" } else { "," };
                let name = serde_json::Value::from(name.as_str());
                write!(json, "{comma}{name}:{}", value_as_json(&row[*place]))
                    .expect("a text takes everything");
            }
            json.push('}');
        }
        json.push(']');
        json
    }

    pub(crate) fn to_table(&self) -> String {
        if self.rows.is_empty() {
            return "(no results)".to_owned();
        }
        let names: Vec<&str> = self.columns.iter().map(|(name, _)| name.as_str()).collect();
        let rows: Vec<Vec<&Value>> = self
            .rows
            .iter()
            .map(|row| self.columns.iter().map(|(_, place)| &row[*place]).collect())
            .collect();
        table::draw(&names, &rows)
    }
}

fn owned(value: ValueRef) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) => Value::Integer(number),
        ValueRef::Real(number) => Value::Real(number),
        ValueRef::Text(text) => Value::Text(String::from_utf8_lossy(text).into_owned()),
        ValueRef::Blob(bytes) => Value::Blob(bytes.to_owned()),
    }
}

/// Names that are whole numbers come first, in their order. Of two columns with
/// one name, the place of the first and the value of the last count.
fn in_order_of_an_object(names: &[String]) -> Vec<(String, usize)> {
    let mut columns: Vec<(String, usize)> = Vec::new();
    for (place, name) in names.iter().enumerate() {
        match columns.iter_mut().find(|(known, _)| known == name) {
            Some(known) => known.1 = place,
            None => columns.push((name.clone(), place)),
        }
    }
    columns.sort_by_key(|(name, _)| {
        name.parse::<u32>()
            .ok()
            .filter(|number| *number < u32::MAX && number.to_string() == *name)
            .unwrap_or(u32::MAX)
    });
    columns
}

/// All numbers are 64-bit floats, as in JavaScript.
#[expect(clippy::cast_precision_loss, reason = "as in JavaScript")]
pub(super) fn number(value: ValueRef) -> Option<String> {
    match value {
        ValueRef::Integer(number) => Some(js::number(number as f64)),
        ValueRef::Real(number) => Some(js::number(number)),
        _ => None,
    }
}

fn value_as_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Real(number) if !number.is_finite() => "null".to_owned(),
        Value::Integer(_) | Value::Real(_) => number(value.into()).expect("it is a number"),
        Value::Text(text) => serde_json::Value::from(text.as_str()).to_string(),
        Value::Blob(bytes) => serde_json::json!({ "type": "Buffer", "data": bytes }).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use codemap_db::rusqlite::Connection;

    use super::*;

    #[test]
    fn writes_what_json_stringify_writes() {
        let db = Connection::open_in_memory().unwrap();
        let sql = "SELECT 1.0 AS b, 2 AS a, 3 AS \"10\", NULL AS \"9\", 4 AS b, 1e21 AS c,
                   'a\"' || char(10, 7) AS d, x'6869' AS e, 9e999 AS f";
        let rows = Rows::read(&mut db.prepare(sql).unwrap()).unwrap();
        assert_eq!(
            rows.to_json(),
            r#"[{"9":null,"10":3,"b":4,"a":2,"c":1e+21,"d":"a\"\n\u0007","e":{"type":"Buffer","data":[104,105]},"f":null}]"#
        );
    }
}
