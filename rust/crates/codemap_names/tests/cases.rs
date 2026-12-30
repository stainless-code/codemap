//! The rows and the expected answers come from the TypeScript version, which is
//! tested with the same files in `src/names-cases.test.ts`.

use std::fs;
use std::path::Path;

use codemap_db::rusqlite::types::Value as SqlValue;
use codemap_db::rusqlite::{self, Connection, params_from_iter};
use serde_json::Value;

const ANSWERS: &str = include_str!("answers.sql");

fn list(value: &Value) -> &[Value] {
    value.as_array().expect("the case has a list here")
}

fn text(value: &Value) -> &str {
    value.as_str().expect("the case has a text here")
}

fn sql_value(value: &Value) -> SqlValue {
    match value {
        Value::Null => SqlValue::Null,
        Value::Number(number) => {
            SqlValue::Integer(number.as_i64().expect("the index has whole numbers here"))
        }
        other => SqlValue::Text(text(other).to_owned()),
    }
}

/// Columns that the case leaves out get a value that nobody reads.
fn insert(
    db: &Connection,
    table: &str,
    columns: Vec<&str>,
    rows: &[Value],
) -> rusqlite::Result<()> {
    let required: Vec<(String, String)> = db
        .prepare(
            "SELECT name, type FROM pragma_table_info(?)
             WHERE \"notnull\" = 1 AND dflt_value IS NULL AND pk = 0",
        )?
        .query_map([table], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let unread: Vec<_> =
        required.iter().filter(|(name, _)| !columns.contains(&name.as_str())).collect();
    let mut names = columns;
    names.extend(unread.iter().map(|(name, _)| name.as_str()));
    let marks = vec!["?"; names.len()].join(", ");
    let sql = format!("INSERT INTO \"{table}\" ({}) VALUES ({marks})", names.join(", "));
    let mut insert = db.prepare(&sql)?;
    for row in rows {
        let unread = unread.iter().map(|(_, column_type)| match column_type.as_str() {
            "TEXT" => SqlValue::Text(String::new()),
            _ => SqlValue::Integer(0),
        });
        insert.execute(params_from_iter(list(row).iter().map(sql_value).chain(unread)))?;
    }
    Ok(())
}

fn answers(case: &Value) -> rusqlite::Result<Vec<String>> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("PRAGMA foreign_keys = OFF")?;
    codemap_db::create_tables(&db)?;
    for (table, content) in case["tables"].as_object().expect("the case has tables") {
        let columns = list(&content["columns"]).iter().map(text).collect();
        insert(&db, table, columns, list(&content["rows"]))?;
    }
    codemap_db::create_indexes(&db)?;
    let libraries: Vec<_> =
        list(&case["libraries"]).iter().map(|pair| (text(&pair[0]), text(&pair[1]))).collect();
    codemap_names::rebuild(&db, &mut |file, source| libraries.contains(&(file, source)))?;
    db.prepare(ANSWERS)?.query_map([], |row| row.get(0))?.collect()
}

#[test]
fn finds_the_names_and_calls_of_every_case_like_the_typescript_version() {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/cases");
    let mut cases = 0;
    let mut different = Vec::new();
    for entry in fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        let case: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        let expected: Vec<_> = list(&case["answers"]).iter().map(text).collect();
        let actual = answers(&case).unwrap();
        if actual != expected {
            let missing = expected.iter().find(|line| !actual.iter().any(|other| other == *line));
            let extra = actual.iter().find(|line| !expected.contains(&line.as_str()));
            different.push(format!("{}\n  - {missing:?}\n  + {extra:?}", path.display()));
        }
        cases += 1;
    }
    assert!(different.is_empty(), "{}", different.join("\n"));
    assert!(cases > 100, "only {cases} cases were found");
}
