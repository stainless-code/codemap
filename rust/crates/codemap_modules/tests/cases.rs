//! Small projects, with the rows that the TypeScript version writes for them.
//! It is tested with the same files in `src/module-cases.test.ts`. `better/`
//! holds what this version finds better, `UPDATE_BETTER=1` writes it.

#![expect(clippy::unwrap_used, reason = "a broken case has to stop the test")]

use std::path::{Path, PathBuf};
use std::{env, fs};

use codemap_db::meta;
use codemap_db::rusqlite::types::{Value as Cell, ValueRef};
use codemap_db::rusqlite::{Connection, params_from_iter};
use codemap_modules::Modules;
use given::Given;
use serde_json::{Map, Value};

/// The task reads the same settings.
#[path = "../../../tasks/modules/src/given.rs"]
mod given;
#[path = "../../../tasks/link.rs"]
mod link;

/// What the crate fills. Everything else is its input.
const FILLED_COLUMNS: [&str; 3] = ["is_barrel", "resolved_path", "re_export_resolved_path"];
const INPUT_TABLES: [&str; 6] =
    ["files", "symbols", "imports", "import_specifiers", "exports", "dynamic_imports"];

#[test]
fn links_every_case_like_the_typescript_version() {
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let tables = read(&tests.join("tables.json"));
    let defaults = read(&tests.join("default-settings.json"));
    let mut cases: Vec<_> =
        fs::read_dir(tests.join("cases")).unwrap().map(|entry| entry.unwrap().path()).collect();
    cases.sort();
    for path in &cases {
        let case = read(path);
        let name = path.file_stem().unwrap().to_str().unwrap();
        let project = Project::write(name, &case);
        let expected = case["rows"].as_object().unwrap();
        let db = index(&tables, expected);

        let given = given(&defaults, &case, &project.0);
        let (inputs, fingerprint) = given.read_inputs(&project.0);
        let modules = Modules::new(&project.0, given.tsconfig());
        modules.resolve_imports(&db).unwrap();
        codemap_db::create_indexes(&db).unwrap();
        modules.link(&db).unwrap();
        modules.write_meta(&db, &inputs, i64::MAX).unwrap();

        let mut found = meta_of(&db, &inputs.fingerprint, &fingerprint.to_string());
        found.retain(|key, _| case["meta"].get(key).is_some());
        found.insert("libraries".to_owned(), libraries(&db, &modules));
        for (table, columns) in &tables {
            found.insert(table.clone(), rows_of(&db, table, &texts(columns)));
        }
        let mut same = case["meta"].as_object().unwrap().clone();
        same.insert("libraries".to_owned(), case["libraries"].clone());
        same.extend(expected.clone());
        let file = tests.join("better").join(path.file_name().unwrap());
        if env::var_os("UPDATE_BETTER").is_some() {
            write_better(&file, &same, &found);
        }
        let better = if file.exists() { read(&file) } else { Map::new() };
        for (key, value) in found {
            let expected = better.get(&key).unwrap_or_else(|| &same[&key]);
            assert_eq!(&value, expected, "{key} of {name}");
        }
    }
    assert!(cases.len() > 40, "only {} cases were found", cases.len());
}

fn read(path: &Path) -> Map<String, Value> {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

/// Only what differs, one row in each line.
fn write_better(file: &Path, same: &Map<String, Value>, found: &Map<String, Value>) {
    let print = |value: &Value| match value.as_array() {
        Some(rows) if !rows.is_empty() => {
            let rows: Vec<_> = rows.iter().map(|row| format!("    {row}")).collect();
            format!("[\n{}\n  ]", rows.join(",\n"))
        }
        _ => value.to_string(),
    };
    let better = found.iter().filter(|(key, value)| same[*key] != **value);
    let better: Vec<_> =
        better.map(|(key, value)| format!("  \"{key}\": {}", print(value))).collect();
    if !better.is_empty() {
        fs::write(file, format!("{{\n{}\n}}\n", better.join(",\n"))).unwrap();
    } else if file.exists() {
        fs::remove_file(file).unwrap();
    }
}

/// The settings of the case before the defaults.
fn given(defaults: &Map<String, Value>, case: &Map<String, Value>, root: &Path) -> Given {
    let mut settings = defaults.clone();
    settings.extend(case["given"].as_object().unwrap().clone());
    if let Some(path) = settings["tsconfigPath"].as_str().filter(|path| *path != "auto") {
        let path = root.join(path).to_str().unwrap().to_owned();
        settings.insert("tsconfigPath".to_owned(), path.into());
    }
    serde_json::from_value(settings.into()).unwrap()
}

/// In the form of the cases: without times, and with one name for all folders
/// outside of the project.
fn meta_of(db: &Connection, inputs: &str, fingerprint: &str) -> Map<String, Value> {
    let list =
        |key: &str| -> Value { serde_json::from_str(&meta(db, key).unwrap().unwrap()).unwrap() };
    let folders = list("import_folders");
    let folders = folders.as_array().unwrap().iter().map(|folder| folder[0].as_str().unwrap());
    let folders = folders.map(|folder| if folder.starts_with("..") { ".." } else { folder });
    let mut parts: Vec<&str> = fingerprint.split(':').collect();
    parts.remove(5);
    let meta = [
        ("resolution_coverage", list("resolution_coverage")),
        ("import_folders", folders.collect()),
        ("tsconfig_files", list("tsconfig_files")),
        ("tracked_manifests", list("tracked_manifests")),
        ("inputs", inputs.into()),
        ("index_fingerprint", parts.into()),
    ];
    meta.into_iter().map(|(key, value)| (key.to_owned(), value)).collect()
}

/// Deleted at the end of a test.
struct Project(PathBuf);

impl Project {
    fn write(name: &str, case: &Map<String, Value>) -> Self {
        let folder = format!("codemap-modules-{}-{name}", std::process::id());
        let root = dunce::canonicalize(env::temp_dir()).unwrap().join(folder);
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
            link::link(root.join(target.as_str().unwrap()), &place(path)).unwrap();
        }
        Self(root)
    }
}

impl Drop for Project {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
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
