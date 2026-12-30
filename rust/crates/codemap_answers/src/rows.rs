use std::collections::BTreeMap;
use std::fmt::Write;

use codemap_db::rusqlite::types::{Value, ValueRef};
use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;
use schemars::JsonSchema;
use serde::Serialize;

use crate::table;

/// A row as a JSON object, for all that looks at single values.
pub type Row = serde_json::Map<String, serde_json::Value>;

/// The names are the columns of the SQL, so no type can know them.
#[derive(JsonSchema)]
#[schemars(rename = "Row")]
#[expect(dead_code, reason = "it only describes a `Row`")]
pub struct RowSchema(BTreeMap<String, Cell>);

#[derive(JsonSchema)]
#[serde(untagged)]
#[expect(dead_code, reason = "it only describes a value of a `Row`")]
enum Cell {
    Null,
    Number(f64),
    Text(String),
    Bytes(Bytes),
}

/// A `BLOB`, as `Buffer` in Node.js writes it.
#[derive(JsonSchema, Serialize)]
struct Bytes {
    r#type: &'static str,
    data: Vec<u8>,
}

/// The rows of an answer, with the columns in the order of a JavaScript object.
#[derive(Clone, Debug, Default)]
pub struct Rows {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
}

impl Rows {
    /// Without `values`, a `?` in the query is `NULL`.
    pub fn read(db: &Connection, sql: &str, values: &[Value]) -> rusqlite::Result<Self> {
        Self::read_at_most(db, sql, values, None)
    }

    /// The same, but it stops at so many megabytes. A join that somebody forgot
    /// to limit would fill the memory.
    pub fn read_at_most(
        db: &Connection,
        sql: &str,
        values: &[Value],
        megabytes: Option<usize>,
    ) -> rusqlite::Result<Self> {
        let mut statement = db.prepare(sql)?;
        if !statement.readonly() {
            // SQLite says so itself only when the statement runs.
            let refused = rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_READONLY);
            return Err(rusqlite::Error::SqliteFailure(refused, None));
        }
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
        let mut size = 0;
        let mut found = statement.raw_query();
        while let Some(row) = found.next()? {
            let cells = places.iter().map(|place| Ok(owned(row.get_ref(*place)?)));
            let cells = cells.collect::<rusqlite::Result<Vec<_>>>()?;
            size += cells.iter().map(size_of_cell).sum::<usize>();
            rows.push(cells);
            if let Some(most) = megabytes.filter(|most| size > most * 1024 * 1024) {
                let count = rows.len();
                let reason = format!(
                    "This answer has more than {most} MB after {count} rows, so it was stopped. Add a LIMIT or a condition, select fewer columns, or ask for count(*)."
                );
                return Err(rusqlite::Error::ToSqlConversionFailure(reason.into()));
            }
        }
        Ok(Self { columns, rows })
    }

    pub fn to_objects(&self) -> Vec<Row> {
        let object = |row: &Vec<Value>| {
            self.columns.iter().cloned().zip(row.iter().map(value_of_json)).collect()
        };
        self.rows.iter().map(object).collect()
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
        let rows = self.rows.iter().map(|row| row.iter().map(table::cell).collect());
        table::draw(&self.columns, rows.collect(), has_colors)
    }
}

/// What it takes in memory, more or less.
fn size_of_cell(cell: &Value) -> usize {
    size_of::<Value>()
        + match cell {
            Value::Text(text) => text.len(),
            Value::Blob(bytes) => bytes.len(),
            Value::Null | Value::Integer(_) | Value::Real(_) => 0,
        }
}

/// As `console.table` of Node draws a list of objects.
pub fn objects_to_table(rows: &[Row], has_colors: bool) -> String {
    let mut columns: Vec<String> = Vec::new();
    for column in rows.iter().flat_map(Row::keys) {
        if !columns.contains(column) {
            columns.push(column.clone());
        }
    }
    let cells = rows.iter().map(|row| {
        let cell = |column| row.get(column).map(|value| table::cell(&value_from_json(value)));
        columns.iter().map(|column| cell(column).unwrap_or_default()).collect()
    });
    table::draw(&columns, cells.collect(), has_colors)
}

fn value_from_json(value: &serde_json::Value) -> Value {
    match value {
        serde_json::Value::Null => Value::Null,
        serde_json::Value::String(text) => Value::Text(text.clone()),
        serde_json::Value::Number(number) => match number.as_i64() {
            Some(whole) => Value::Integer(whole),
            None => Value::Real(number.as_f64().unwrap_or(f64::NAN)),
        },
        // Rows come from SQL, which has nothing else.
        other => Value::Text(other.to_string()),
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

/// Numbers are those of JavaScript, so a whole one has no fraction.
#[expect(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    reason = "a number of JavaScript"
)]
fn value_of_json(value: &Value) -> serde_json::Value {
    const LARGEST_WHOLE: f64 = 9_007_199_254_740_992.0;
    let number = |number: f64| {
        if number.fract() == 0.0 && number.abs() <= LARGEST_WHOLE {
            (number as i64).into()
        } else {
            number.into()
        }
    };
    match value {
        Value::Null => serde_json::Value::Null,
        Value::Integer(whole) => number(*whole as f64),
        Value::Real(real) => number(*real),
        Value::Text(text) => text.as_str().into(),
        Value::Blob(bytes) => serde_json::to_value(Bytes { r#type: "Buffer", data: bytes.clone() })
            .expect("a text and numbers"),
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

fn value_as_json(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Real(number) if !number.is_finite() => "null".to_owned(),
        Value::Integer(_) | Value::Real(_) => number(value.into()).expect("it is a number"),
        Value::Text(text) => serde_json::Value::from(text.as_str()).to_string(),
        Value::Blob(_) => value_of_json(value).to_string(),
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
        let objects = rows.to_objects();
        assert_eq!(js::stringify(&objects), rows.to_json());
    }

    #[test]
    fn sqlite_can_calculate() {
        let db = Connection::open_in_memory().unwrap();
        let rows = Rows::read(&db, "SELECT POWER(2, 3) + SQRT(4) AS n", &[]).unwrap();
        assert_eq!(rows.to_json(), r#"[{"n":10}]"#);
    }
}
