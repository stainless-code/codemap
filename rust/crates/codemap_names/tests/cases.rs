//! The rows and the expected answers come from the TypeScript version, which is
//! tested with the same files in `src/names-cases.test.ts`. `better/` holds what
//! this version answers better, `UPDATE_BETTER=1` writes it.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::path::Path;
use std::{env, fs};

use codemap_db::rows_of;
use codemap_db::rusqlite::types::Value as SqlValue;
use codemap_db::rusqlite::{self, Connection, params_from_iter};
use serde_json::{Value, json};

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
    let has_numbers = rows_of(table) != table;
    if has_numbers {
        let place = columns.iter().position(|name| *name == "file_path").expect("a path");
        for row in rows {
            let number = "INSERT OR IGNORE INTO file_numbers (path) VALUES (?)";
            db.execute(number, [text(&row[place])])?;
        }
    }
    let required: Vec<(String, String)> = db
        .prepare(
            "SELECT name, type FROM pragma_table_info(?)
             WHERE \"notnull\" = 1 AND dflt_value IS NULL AND pk = 0",
        )?
        .query_map([rows_of(table)], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let unread: Vec<_> = required
        .iter()
        .filter(|(name, _)| !columns.contains(&name.as_str()) && name != "file")
        .collect();
    let mut names = columns;
    names.extend(unread.iter().map(|(name, _)| name.as_str()));
    let mut marks = vec!["?"; names.len()];
    if has_numbers {
        let place = names.iter().position(|name| *name == "file_path").expect("a path");
        names[place] = "file";
        marks[place] = "(SELECT id FROM file_numbers WHERE path = ?)";
    }
    let (names, marks) = (names.join(", "), marks.join(", "));
    let sql = format!("INSERT INTO \"{}\" ({names}) VALUES ({marks})", rows_of(table));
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

fn write_better(file: &Path, same: &[&str], actual: &[String]) {
    let mut gone = same.to_vec();
    let mut new = Vec::new();
    for answer in actual {
        match gone.iter().position(|line| line == answer) {
            Some(at) => drop(gone.remove(at)),
            None => new.push(answer),
        }
    }
    if !(gone.is_empty() && new.is_empty()) {
        let better = serde_json::to_string_pretty(&json!({ "gone": gone, "new": new })).unwrap();
        fs::write(file, better + "\n").unwrap();
    } else if file.exists() {
        fs::remove_file(file).unwrap();
    }
}

fn read_better(file: &Path) -> Value {
    let text = fs::read_to_string(file).unwrap_or_else(|_| r#"{"gone":[],"new":[]}"#.to_owned());
    serde_json::from_str(&text).unwrap()
}

fn with_better<'a>(mut same: Vec<&'a str>, better: &'a Value) -> Vec<&'a str> {
    for gone in list(&better["gone"]) {
        let at = same.iter().position(|line| *line == text(gone));
        same.remove(at.expect("the TypeScript version doesn't give this answer"));
    }
    same.extend(list(&better["new"]).iter().map(text));
    same
}

#[test]
fn finds_the_names_and_calls_of_every_case_like_the_typescript_version() {
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let mut cases = 0;
    let mut different = Vec::new();
    for entry in fs::read_dir(tests.join("cases")).unwrap() {
        let path = entry.unwrap().path();
        let case: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        let same: Vec<_> = list(&case["answers"]).iter().map(text).collect();
        let mut actual = answers(&case).unwrap();
        let file = tests.join("better").join(path.file_name().unwrap());
        if env::var_os("UPDATE_BETTER").is_some() {
            write_better(&file, &same, &actual);
        }
        let better = read_better(&file);
        let mut expected = with_better(same, &better);
        actual.sort_unstable();
        expected.sort_unstable();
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
