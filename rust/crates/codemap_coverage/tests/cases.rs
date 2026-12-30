//! The expected rows come from the TypeScript version, which is tested with the
//! same reports in `src/coverage-cases.test.ts`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use codemap_coverage::{Request, Summary, ingest};
use codemap_db::rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use tempfile::TempDir;

#[path = "../../../tasks/link.rs"]
mod link;

#[derive(Deserialize)]
struct Case {
    name: String,
    write: BTreeMap<String, Value>,
    #[serde(default)]
    link: BTreeMap<String, String>,
    indexed: Vec<String>,
    #[serde(default)]
    functions: Vec<(String, String, i64, i64)>,
    ask: Ask,
    is: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ask {
    path: String,
    #[serde(default)]
    runtime: bool,
    #[serde(default)]
    confine_to_root: bool,
}

struct Project {
    _folder: TempDir,
    top: PathBuf,
    db: Connection,
}

impl Project {
    fn new(indexed: &[String], functions: &[(String, String, i64, i64)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let top = dunce::canonicalize(folder.path()).unwrap();
        let db = Connection::open_in_memory().unwrap();
        codemap_db::create_tables(&db).unwrap();
        for path in indexed {
            db.execute(
                "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
                 VALUES (?, '', 0, 0, 'ts', 0, 0)",
                [path],
            )
            .unwrap();
        }
        for (path, name, start, end) in functions {
            db.execute(
                "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, body_line_count)
                 VALUES (?, ?, 'function', ?, ?, '', 1)",
                (path, name, start, end),
            )
            .unwrap();
        }
        db.execute("INSERT INTO coverage VALUES ('gone.ts', 'old', 1, 0, 0, 1)", []).unwrap();
        Self { _folder: folder, top, db }
    }

    fn place(&self, path: &str) -> PathBuf {
        let place = self.top.join(path);
        fs::create_dir_all(place.parent().unwrap()).unwrap();
        place
    }

    fn write(&self, path: &str, text: &str) {
        fs::write(self.place(path), self.with_top(text)).unwrap();
    }

    /// Reports have `/` in all paths here, which Windows takes too.
    fn top_with_slashes(&self) -> String {
        let top = self.top.to_str().unwrap();
        if cfg!(windows) { top.replace('\\', "/") } else { top.to_owned() }
    }

    fn with_top(&self, text: &str) -> String {
        let top = self.top_with_slashes();
        if cfg!(windows) {
            // A URL has a `/` before the drive. One with a server is a path
            // there, but nothing on other systems.
            text.replace("file://<top>", &format!("file:///{top}"))
                .replace("file://localhost<top>", &format!("file://localhost/{top}"))
                .replace("file://server/", "http://server/")
                .replace("<top>", &top)
        } else {
            text.replace("<top>", &top)
        }
    }

    fn ingest(&mut self, path: &str) -> Result<Summary, String> {
        self.answer(&Ask { path: path.to_owned(), runtime: false, confine_to_root: false })
    }

    fn answer(&mut self, ask: &Ask) -> Result<Summary, String> {
        let path = self.with_top(&ask.path);
        let request = Request {
            path: Path::new(&path),
            is_runtime: ask.runtime,
            is_confined: ask.confine_to_root,
        };
        ingest(&mut self.db, &self.top.join("project"), &request)
            .map_err(|refusal| refusal.to_string())
    }

    fn rows(&self) -> Value {
        let rows: String = self
            .db
            .query_row(
                "SELECT json_group_array(json(row)) FROM (
                   SELECT file_path AS a, name AS b, line_start AS c, json_array(file_path, name,
                     line_start, hit_statements, total_statements, coverage_pct) AS row
                   FROM coverage UNION ALL
                   SELECT key, value, NULL, json_array(key, value, NULL, NULL, NULL, NULL)
                   FROM meta WHERE key IN
                     ('coverage_last_ingested_path', 'coverage_last_ingested_format')
                   ORDER BY 1, 2, 3)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        serde_json::from_str(&rows).unwrap()
    }

    /// Name, hits and total of each function.
    fn counts(&self) -> Vec<(String, i64, i64)> {
        self.db
            .prepare("SELECT name, hit_statements, total_statements FROM coverage ORDER BY name")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }
}

#[test]
fn stores_the_coverage_of_the_typescript_version() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    for Case { name, write, link, indexed, functions, ask, is: expected } in cases {
        let mut project = Project::new(&indexed, &functions);
        for (path, content) in write {
            match content {
                Value::String(text) => project.write(&path, &text),
                json => project.write(&path, &json.to_string()),
            }
        }
        for (path, target) in link {
            link::link(target, &project.place(&path)).unwrap();
        }

        let answer = project.answer(&ask);

        let says = answer.map_or_else(Value::from, |summary| json!(summary));
        let is = json!({ "says": says, "rows": project.rows() }).to_string();
        let is = if cfg!(windows) { is.replace(r"\\", "/") } else { is };
        let is = is.replace(&project.top_with_slashes(), "<top>");
        let is: Value = serde_json::from_str(&is).unwrap();
        assert_eq!(numbers(is), numbers(expected), "{name}");
    }
}

/// `100` and `100.0` are the same.
fn numbers(value: Value) -> Value {
    match value {
        Value::Number(number) => number.as_f64().into(),
        Value::Array(items) => items.into_iter().map(numbers).collect(),
        Value::Object(fields) => {
            fields.into_iter().map(|(key, value)| (key, numbers(value))).collect()
        }
        other => other,
    }
}

fn function(name: &str, start: i64, end: i64) -> (String, String, i64, i64) {
    ("a.ts".to_owned(), name.to_owned(), start, end)
}

#[test]
fn several_records_about_a_file_count_once() {
    let functions = [function("used", 1, 3), function("unused", 5, 7)];
    let mut project = Project::new(&["a.ts".to_owned()], &functions);
    let record = |used: u8, unused: u8| {
        format!(
            "SF:a.ts\nFN:1,used\nFN:5,unused\nFNDA:{used},used\nFNDA:{unused},unused\n\
             DA:1,1\nDA:2,{used}\nDA:5,1\nDA:6,{unused}\nend_of_record\n"
        )
    };
    project.write("project/lcov.info", &[record(0, 0), record(3, 0)].concat());

    project.ingest("lcov.info").unwrap();

    assert_eq!(project.counts(), [("unused".to_owned(), 0, 2), ("used".to_owned(), 2, 2)]);
}

#[test]
fn a_name_that_starts_with_two_dots_is_in_the_project() {
    let mut project = Project::new(&["..a.ts".to_owned()], &[]);
    project.write("project/lcov.info", "SF:..a.ts\nDA:1,1\nend_of_record\n");

    assert_eq!(project.ingest("lcov.info").unwrap().ingested.files, 1);
}

#[test]
fn a_second_report_replaces_only_its_own_files() {
    let mut project = Project::new(&["a.ts".to_owned(), "b.ts".to_owned()], &[]);
    project.write("project/1.info", "SF:a.ts\nDA:1,0\nend_of_record\nSF:b.ts\nDA:1,0\n");
    project.write("project/2.info", "SF:a.ts\nDA:1,1\n");
    assert_eq!(project.ingest("1.info").unwrap().pruned_orphans, 1);

    let second = project.ingest("2.info").unwrap();

    assert_eq!((second.ingested.files, second.pruned_orphans), (1, 0));
    let module = |hit| ("<module>".to_owned(), hit, 1);
    let mut counts = project.counts();
    counts.sort_unstable();
    assert_eq!(counts, [module(0), module(1)]);
}

#[test]
fn needs_an_index_of_this_version() {
    let mut project = Project::new(&[], &[]);
    project.write("project/lcov.info", "");
    codemap_db::set_meta(&project.db, "schema_version", "1").unwrap();
    let old = project.ingest("lcov.info").unwrap_err();
    assert_eq!(old, "The index is from an older build. Run `codemap --full`.");

    project.db = Connection::open_in_memory().unwrap();
    let none = project.ingest("lcov.info").unwrap_err();
    assert!(none.contains("there is no index for "), "{none}");
}
