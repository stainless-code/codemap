//! Small projects, with the rows that the TypeScript version writes for them.
//! It is tested with the same files in `src/module-cases.test.ts`.

#![expect(clippy::unwrap_used, reason = "a broken case has to stop the test")]

use std::fs;
use std::path::{Path, PathBuf};

use codemap_db::rusqlite::types::{Value as Cell, ValueRef};
use codemap_db::rusqlite::{Connection, params_from_iter};
use codemap_modules::{Modules, Tsconfig};
use serde_json::{Map, Value};

/// What the crate fills. Everything else is its input.
const FILLED_COLUMNS: [&str; 3] = ["is_barrel", "resolved_path", "re_export_resolved_path"];
const INPUT_TABLES: [&str; 6] =
    ["files", "symbols", "imports", "import_specifiers", "exports", "dynamic_imports"];

#[test]
fn links_every_case_like_the_typescript_version() {
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let tables = read(&tests.join("tables.json"));
    let mut cases: Vec<_> =
        fs::read_dir(tests.join("cases")).unwrap().map(|entry| entry.unwrap().path()).collect();
    cases.sort();
    for path in &cases {
        let case = read(path);
        let name = path.file_stem().unwrap().to_str().unwrap();
        let project = Project::write(name, &case);
        let expected = case["rows"].as_object().unwrap();
        let db = index(&tables, expected);

        let modules = Modules::new(&project.0, tsconfig(&project.0, &case));
        modules.resolve_imports(&db).unwrap();
        codemap_db::create_indexes(&db).unwrap();
        modules.link(&db).unwrap();

        assert_eq!(libraries(&db, &modules), case["libraries"], "libraries of {name}");
        for (table, columns) in &tables {
            let rows = rows_of(&db, table, &texts(columns));
            assert_eq!(rows, expected[table], "{table} of {name}");
        }
    }
    assert!(cases.len() > 40, "only {} cases were found", cases.len());
}

fn read(path: &Path) -> Map<String, Value> {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

fn tsconfig(root: &Path, case: &Map<String, Value>) -> Tsconfig {
    match case.get("tsconfigPath") {
        None => Tsconfig::Nearest,
        Some(Value::String(path)) => Tsconfig::File(root.join(path)),
        Some(_) => Tsconfig::None,
    }
}

/// Deleted at the end of a test.
struct Project(PathBuf);

impl Project {
    fn write(name: &str, case: &Map<String, Value>) -> Self {
        let folder = format!("codemap-modules-{}-{name}", std::process::id());
        let root = std::env::temp_dir().canonicalize().unwrap().join(folder);
        fs::create_dir(&root).unwrap();
        let place = |path: &str| {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            path
        };
        for (path, text) in case["files"].as_object().unwrap() {
            fs::write(place(path), text.as_str().unwrap()).unwrap();
        }
        for (path, target) in case.get("links").and_then(Value::as_object).into_iter().flatten() {
            link(&root.join(target.as_str().unwrap()), &place(path));
        }
        Self(root)
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[cfg(unix)]
fn link(target: &Path, path: &Path) {
    std::os::unix::fs::symlink(target, path).unwrap();
}

#[cfg(windows)]
fn link(target: &Path, path: &Path) {
    std::os::windows::fs::symlink_dir(target, path).unwrap();
}

/// An index with the input alone.
fn index(tables: &Map<String, Value>, rows: &Map<String, Value>) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    codemap_db::create_tables(&db).unwrap();
    for table in INPUT_TABLES {
        let columns = texts(&tables[table]);
        let other = other_columns(&db, table, &columns);
        let names = columns.iter().copied().chain(other.iter().map(|(name, _)| name.as_str()));
        let values = columns
            .iter()
            .map(|name| if FILLED_COLUMNS.contains(name) { "NULL" } else { "?" })
            .chain(other.iter().map(|(_, value)| *value));
        let sql = format!(
            "INSERT INTO {table} ({}) VALUES ({})",
            names.collect::<Vec<_>>().join(", "),
            values.collect::<Vec<_>>().join(", ")
        );
        let sql = if table == "files" { sql.replacen("NULL", "0", 1) } else { sql };
        for row in rows[table].as_array().unwrap() {
            let cells = columns.iter().zip(row.as_array().unwrap());
            let cells = cells.filter(|(name, _)| !FILLED_COLUMNS.contains(name));
            db.execute(&sql, params_from_iter(cells.map(|(_, value)| cell(value)))).unwrap();
        }
    }
    db
}

/// Those that need a value, and one that the crate doesn't look at.
fn other_columns(db: &Connection, table: &str, known: &[&str]) -> Vec<(String, &'static str)> {
    let mut statement = db
        .prepare(
            "SELECT name, type FROM pragma_table_info(?)
             WHERE \"notnull\" = 1 AND dflt_value IS NULL AND name <> 'id'",
        )
        .unwrap();
    let columns = statement
        .query_map([table], |row| {
            let is_text = row.get::<_, String>(1)? == "TEXT";
            Ok((row.get::<_, String>(0)?, if is_text { "''" } else { "0" }))
        })
        .unwrap();
    columns.map(Result::unwrap).filter(|(name, _)| !known.contains(&name.as_str())).collect()
}

fn rows_of(db: &Connection, table: &str, columns: &[&str]) -> Value {
    let list = columns.join(", ");
    let mut statement = db.prepare(&format!("SELECT {list} FROM {table} ORDER BY {list}")).unwrap();
    let rows = statement
        .query_map([], |row| {
            Ok((0..columns.len())
                .map(|column| match row.get_ref(column).unwrap() {
                    ValueRef::Integer(number) => Value::from(number),
                    ValueRef::Text(text) => Value::from(std::str::from_utf8(text).unwrap()),
                    _ => Value::Null,
                })
                .collect::<Value>())
        })
        .unwrap();
    rows.map(Result::unwrap).collect()
}

fn libraries(db: &Connection, modules: &Modules) -> Value {
    let imports = rows_of(db, "imports", &["id", "file_path", "source"]);
    let imports = imports.as_array().unwrap().iter().map(|row| (&row[1], &row[2]));
    imports
        .filter(|(file, source)| {
            modules.is_library(file.as_str().unwrap(), source.as_str().unwrap())
        })
        .map(|(file, source)| Value::from_iter([file.clone(), source.clone()]))
        .collect()
}

fn cell(value: &Value) -> Cell {
    match value {
        Value::Number(number) => Cell::Integer(number.as_i64().unwrap()),
        Value::String(text) => Cell::Text(text.clone()),
        _ => Cell::Null,
    }
}

fn texts(list: &Value) -> Vec<&str> {
    list.as_array().unwrap().iter().map(|text| text.as_str().unwrap()).collect()
}
