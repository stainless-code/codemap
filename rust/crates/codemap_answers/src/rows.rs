use std::fmt::Write;

use codemap_db::rusqlite::types::{Value, ValueRef};
use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;

use crate::table;

/// The rows of an answer, with the columns in the order of a JavaScript object.
#[derive(Clone, Debug, Default)]
pub struct Rows {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
}

impl Rows {
    /// Without `values`, a `?` in the query is `NULL`.
    pub fn read(db: &Connection, sql: &str, values: &[Value]) -> rusqlite::Result<Self> {
        let mut statement = db.prepare(sql)?;
        if statement.column_count() == 0 {
            let reason = "This statement does not return data. Use run() instead".to_owned();
            return Err(rusqlite::Error::ToSqlConversionFailure(reason.into()));
        }
        let expected = statement.parameter_count();
        if !values.is_empty() && values.len() != expected {
            return Err(rusqlite::Error::InvalidParameterCount(values.len(), expected));
        }
        for (index, value) in values.iter().enumerate() {
            statement.raw_bind_parameter(index + 1, value)?;
        }
        let names: Vec<String> = statement.column_names().map(str::to_owned).collect();
        let (columns, places): (_, Vec<usize>) = in_order_of_an_object(names).into_iter().unzip();
        let mut rows = Vec::new();
        let mut found = statement.raw_query();
        while let Some(row) = found.next()? {
            let cells = places.iter().map(|place| Ok(owned(row.get_ref(*place)?)));
            rows.push(cells.collect::<rusqlite::Result<_>>()?);
        }
        Ok(Self { columns, rows })
    }

    /// As `JSON.stringify` writes it.
    pub fn to_json(&self) -> String {
        let mut json = "[".to_owned();
        for (index, row) in self.rows.iter().enumerate() {
            json.push_str(if index == 0 { "{" } else { ",{" });
            for (at, (name, value)) in self.columns.iter().zip(row).enumerate() {
                let comma = if at == 0 { "" } else { "," };
                let name = serde_json::Value::from(name.as_str());
                write!(json, "{comma}{name}:{}", value_as_json(value))
                    .expect("a text takes everything");
            }
            json.push('}');
        }
        json.push(']');
        json
    }

    /// As `console.table` of Node draws it.
    pub fn to_table(&self, has_colors: bool) -> String {
        if self.rows.is_empty() {
            return "(no results)".to_owned();
        }
        table::draw(&self.columns, &self.rows, has_colors)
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
fn in_order_of_an_object(names: Vec<String>) -> Vec<(String, usize)> {
    let mut columns: Vec<(String, usize)> = Vec::new();
    for (place, name) in names.into_iter().enumerate() {
        match columns.iter_mut().find(|(known, _)| *known == name) {
            Some(known) => known.1 = place,
            None => columns.push((name, place)),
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
pub(crate) fn number(value: ValueRef) -> Option<String> {
    match value {
        ValueRef::Integer(number) => Some(js::number(number as f64)),
        ValueRef::Real(number) => Some(js::number(number)),
        _ => None,
    }
}

/// As `JSON.stringify` writes it.
pub fn value_as_json(value: &Value) -> String {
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
    use super::*;

    #[test]
    fn writes_what_json_stringify_writes() {
        let db = Connection::open_in_memory().unwrap();
        let sql = "SELECT 1.0 AS b, 2 AS a, 3 AS \"10\", NULL AS \"9\", 4 AS b, 1e21 AS c,
                   'a\"' || char(10, 7) AS d, x'6869' AS e, 9e999 AS f";
        let rows = Rows::read(&db, sql, &[]).unwrap();
        assert_eq!(
            rows.to_json(),
            r#"[{"9":null,"10":3,"b":4,"a":2,"c":1e+21,"d":"a\"\n\u0007","e":{"type":"Buffer","data":[104,105]},"f":null}]"#
        );
    }
}
