//! The expected rows come from the TypeScript version, which is tested with the
//! same reports in `src/coverage-cases.test.ts`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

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

    /// Every file is equally old.
    fn write(&self, path: &str, text: &str) {
        self.write_at(path, text, 1_000);
    }

    fn write_at(&self, path: &str, text: &str, seconds: u64) {
        let mut file = File::create(self.place(path)).unwrap();
        file.write_all(self.with_top(text).as_bytes()).unwrap();
        file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds)).unwrap();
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
                .replace("file:<top>", &format!("file:/{top}"))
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

const TYPESCRIPT: &str = "interface Long {
  a: string;
}
enum Kind {
  A,
}
export function called(x?: number): number {
  return x ?? Kind.A;
}
export function never(x: number): number {
  const twice: number = x * 2;
  return twice;
}
";

/// What Node.js 24 writes with `--experimental-transform-types` after a call of
/// `called`. The places are those of the JavaScript that it made.
fn coverage_of_node(script: &str, source: &str, map: &str) -> String {
    let functions = r#"[
        {"ranges": [{"startOffset": 0, "endOffset": 582, "count": 1}]},
        {"ranges": [{"startOffset": 25, "endOffset": 91, "count": 1}]},
        {"ranges": [{"startOffset": 112, "endOffset": 153, "count": 1},
                    {"startOffset": 146, "endOffset": 150, "count": 0}]},
        {"ranges": [{"startOffset": 161, "endOffset": 225, "count": 0}]}
    ]"#;
    let mappings = "AAGA,IAAA,AAAK,8BAAA;;WAAA;EAAA;AAGL,OAAO,SAAS,OAAO,CAAU;IAC/B,OAAO;AACT;AACA,OAAO,SAAS,MAAM,CAAS;IAC7B,MAAM,QAAgB,IAAI;IAC1B,OAAO;AACT";
    let map = map
        .replace("<source>", source)
        .replace("<mappings>", mappings)
        .replace("<lengths>", "[41, 30, 16, 14, 27, 18, 1, 26, 24, 17, 1, 0, 0, 354]");
    format!(
        r#"{{"result": [{{"url": "{script}", "functions": {functions}}}],
             "source-map-cache": {{"{script}": {map}}}}}"#
    )
}

const MAP: &str = r#"{"lineLengths": <lengths>,
    "data": {"version": 3, "sources": ["<source>"], "mappings": "<mappings>"}}"#;

fn functions_of_typescript(path: &str) -> [(String, String, i64, i64); 2] {
    [("called", 7, 9), ("never", 10, 13)]
        .map(|(name, start, end)| (path.to_owned(), name.to_owned(), start, end))
}

#[test]
fn a_function_that_never_ran_has_no_coverage_in_compiled_code_either() {
    let own = "file://<top>/project/src/a.ts";
    let built = "file://<top>/project/dist/a.js";
    for (script, source) in [(own, own), (built, "../src/a.ts"), (built, own)] {
        let mut project =
            Project::new(&["src/a.ts".to_owned()], &functions_of_typescript("src/a.ts"));
        project.write("project/src/a.ts", TYPESCRIPT);
        project.write("project/v8/coverage-1.json", &coverage_of_node(script, source, MAP));
        let ask = Ask { path: "v8".to_owned(), runtime: true, confine_to_root: true };

        let summary = project.answer(&ask).unwrap();

        assert_eq!((summary.ingested.files, summary.skipped.compiled_files), (1, 0), "{script}");
        let counts = project.counts();
        let of = |name: &str| counts.iter().find(|count| count.0 == name).unwrap();
        assert_eq!(of("never").1, 0, "{counts:?}");
        assert!(of("called").1 > 0, "{counts:?}");
    }
}

#[test]
fn compiled_code_without_a_way_to_its_source_is_left_out() {
    let script = "file://<top>/project/a.ts";
    let without_map = coverage_of_node(script, "", r#"{"lineLengths": <lengths>, "data": null}"#);
    let of_istanbul = r#"{"a.ts": {"path": "a.ts", "inputSourceMap": {"version": 3},
        "statementMap": {"0": {"start": {"line": 1}, "end": {"line": 1}}}, "s": {"0": 1}}}"#;
    for (report, text, ask, runtime) in [
        ("project/v8/coverage-1.json", &*without_map, "v8", true),
        ("project/raw.json", of_istanbul, "raw.json", false),
    ] {
        let mut project = Project::new(&["a.ts".to_owned()], &functions_of_typescript("a.ts"));
        project.write("project/a.ts", TYPESCRIPT);
        project.write(report, text);

        let summary =
            project.answer(&Ask { path: ask.to_owned(), runtime, confine_to_root: false }).unwrap();

        assert_eq!((summary.ingested.files, summary.skipped.compiled_files), (0, 1), "{ask}");
        assert_eq!(project.counts(), []);
    }
}

#[test]
fn knows_a_file_however_the_report_writes_its_path() {
    for path in [
        "file://<top>/project/src/a b.ts",
        "file://<top>/project/src/a%20b.ts",
        "src/file:<top>/project/src/a b.ts",
        r"src\a b.ts",
    ] {
        let mut project = Project::new(&["src/a b.ts".to_owned()], &[]);
        project.write("project/lcov.info", &format!("SF:{path}\nDA:1,1\nend_of_record\n"));
        assert_eq!(project.ingest("lcov.info").unwrap().ingested.files, 1, "{path}");
    }

    let mut project = Project::new(&["src/a b.ts".to_owned()], &[]);
    let path = project.with_top("src/file:<top>/project/src/a b.ts").replace('/', r"\");
    project.write("project/lcov.info", &format!("SF:{path}\nDA:1,1\nend_of_record\n"));
    assert_eq!(project.ingest("lcov.info").unwrap().ingested.files, 1, "{path}");
}

#[test]
fn names_files_that_are_newer_than_the_report() {
    let mut project = Project::new(&["old.ts".to_owned(), "new.ts".to_owned()], &[]);
    let records = ["old.ts", "new.ts"].map(|path| format!("SF:{path}\nDA:1,1\nend_of_record\n"));
    project.write_at("project/old.ts", "old();", 1_001);
    project.write_at("project/lcov.info", &records.concat(), 1_000);
    project.write_at("project/new.ts", "new();", 1_002);

    let summary = project.ingest("lcov.info").unwrap();

    assert_eq!(summary.ingested.files, 2);
    assert_eq!(summary.changed_files, ["new.ts"]);
    let measured: String = project
        .db
        .query_row("SELECT value FROM meta WHERE key = 'coverage_measured_at'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(measured, "1000000");
}
