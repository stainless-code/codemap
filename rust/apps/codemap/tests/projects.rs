//! Runs the program on small projects. What it has to say and to store comes
//! from the TypeScript version, which gets the same projects in
//! `src/project-cases.test.ts`. `better` lists the rows that this version stores
//! better on purpose. `UPDATE_BETTER=1` writes them.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::path::{Path, PathBuf};
use std::{env, fs};

use project::{Answer, Step, codemap};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tempfile::TempDir;

const CASES: &str = include_str!("projects.json");
const ROWS: &str = include_str!("rows.sql");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    #[serde(default)]
    project_folder: String,
    #[serde(default)]
    has_no_git: bool,
    steps: Vec<Step>,
    args: Vec<String>,
    #[serde(default)]
    queries: Vec<Vec<String>>,
    is: Value,
    #[serde(default)]
    better: Vec<Better>,
    /// Lines that TypeScript doesn't have.
    #[serde(default)]
    also_says: Vec<String>,
}

/// A row that is new has no `before`, one that is gone no `after`.
#[derive(Clone, Deserialize, Serialize)]
struct Better {
    #[serde(skip_serializing_if = "Option::is_none")]
    before: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    after: Option<Value>,
}

fn prepare(case: &Case) -> (TempDir, PathBuf) {
    let (folder, top) = project::make(!case.has_no_git);
    case.steps.iter().for_each(|step| step.apply(&top));
    let root = if case.project_folder.is_empty() { top } else { top.join(&case.project_folder) };
    (folder, root)
}

fn index(root: &Path, case: &Case) -> Value {
    let Answer { code, out, err } = codemap(root, &case.args);
    let before_counts = out.split("\n\n  Codemap (full").next().unwrap();
    let mut said = format!("{before_counts}\n{err}").replace(root.to_str().unwrap(), "<root>");
    if cfg!(windows) {
        said = said.replace('\\', "/");
    }
    // What follows depends on the version of Git.
    if let Some(start) = said.find("git log failed (fatal") {
        let end = start + said[start..].find("[<file>...]')").unwrap() + "[<file>...]')".len();
        said.replace_range(start..end, "git log failed");
    }
    let says: Vec<&str> = said.split('\n').filter(|line| !line.trim_ascii().is_empty()).collect();
    let rows = codemap(root, &["query", "--no-auto-index", "--json", ROWS]);
    let answers: Vec<Answer> = case
        .queries
        .iter()
        .map(|query| {
            let start = ["query", "--no-auto-index"].map(str::to_owned);
            codemap(root, &[&start, query.as_slice()].concat())
        })
        .collect();
    json!({
        "code": code,
        "says": says,
        "rows": serde_json::from_str::<Value>(&rows.out).unwrap(),
        "answers": answers,
    })
}

#[test]
fn indexes_small_projects_like_the_typescript_version() {
    let mut cases: Vec<Case> = serde_json::from_str(CASES).unwrap();
    let mut wrong = Vec::new();
    let mut better = Vec::new();
    for case in &mut cases {
        let (_folder, root) = prepare(case);
        let mut is = index(&root, case);
        for line in &case.also_says {
            let says = is["says"].as_array_mut().unwrap();
            let at = says.iter().position(|said| said == line);
            says.remove(at.unwrap_or_else(|| panic!("{}: nothing says {line}", case.name)));
        }
        better.push(find_better(&case.is["rows"], &is["rows"]));
        if let Value::Array(rows) = &mut case.is["rows"] {
            replace(rows, &case.better);
        }
        for (part, should) in case.is.as_object().unwrap() {
            for (is, should) in differences(&is[part], should) {
                let name = &case.name;
                wrong.push(format!("{name}: {part}\n  is     {is}\n  should {should}"));
            }
        }
    }
    if env::var_os("UPDATE_BETTER").is_some() {
        write_better(better);
        return;
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

fn replace(rows: &mut Vec<Value>, better: &[Better]) {
    for Better { before, after } in better {
        let at = before.as_ref().map(|before| rows.iter().position(|row| row == before).unwrap());
        match (at, after.clone()) {
            (Some(at), Some(after)) => rows[at] = after,
            (Some(at), None) => drop(rows.remove(at)),
            (None, Some(after)) => rows.push(after),
            (None, None) => {}
        }
    }
    // As in `rows.sql`.
    let text = |row: &Value, column: &str| row[column].as_str().unwrap_or_default().to_owned();
    rows.sort_by_cached_key(|row| (text(row, "table"), text(row, "row")));
}

/// Rows of the same table are pairs, in their order.
fn find_better(should: &Value, is: &Value) -> Vec<Better> {
    let [should, is] = [should, is].map(|rows| rows.as_array().unwrap());
    let mut after: Vec<&Value> = is.iter().filter(|row| !should.contains(row)).collect();
    let gone = should.iter().filter(|row| !is.contains(row));
    let mut better: Vec<Better> = gone
        .map(|before| {
            let at = after.iter().position(|after| after["table"] == before["table"]);
            Better { before: Some(before.clone()), after: at.map(|at| after.remove(at).clone()) }
        })
        .collect();
    better.extend(after.into_iter().map(|row| Better { before: None, after: Some(row.clone()) }));
    better
}

fn write_better(better: Vec<Vec<Better>>) {
    let mut cases: Vec<Map<String, Value>> = serde_json::from_str(CASES).unwrap();
    for (case, better) in cases.iter_mut().zip(better) {
        case.shift_remove("better");
        if !better.is_empty() {
            case.insert("better".to_owned(), json!(better));
        }
    }
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/projects.json");
    fs::write(file, serde_json::to_string_pretty(&cases).unwrap() + "\n").unwrap();
}

fn differences(is: &Value, should: &Value) -> Vec<(Value, Value)> {
    match (is.as_array(), should.as_array()) {
        (Some(is), Some(should)) if is.len() == should.len() => {
            is.iter().cloned().zip(should.iter().cloned()).filter(|(a, b)| a != b).collect()
        }
        _ if is == should => Vec::new(),
        _ => vec![(is.clone(), should.clone())],
    }
}

/// Otherwise a new column would never be compared.
#[test]
fn the_cases_compare_every_column() {
    const TIMES: [&str; 3] = ["indexed_at", "last_modified", "computed_at"];
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    codemap(root, &["--full"]);
    let columns = "SELECT 'FROM \"' || t.name || '\"' AS place, t.name, c.name AS column_name
        FROM sqlite_schema AS t, pragma_table_info(t.name) AS c
        WHERE (t.type = 'table' OR t.name IN ('calls', 'references'))
          AND t.name NOT LIKE 'sqlite%'
          AND t.name NOT IN ('query_baselines', 'coverage', 'recipe_recency',
            'call_rows', 'reference_rows', 'file_numbers')";

    let answer = codemap(root, &["query", "--json", columns]);

    let columns: Vec<Value> = serde_json::from_str(&answer.out).unwrap();
    assert!(columns.len() > 200, "{}", columns.len());
    for column in columns {
        let [place, name] = ["place", "column_name"].map(|key| column[key].as_str().unwrap());
        let line = ROWS.split('\n').find(|line| line.contains(place));
        let is_compared = line.is_some_and(|line| line.contains(&format!("\"{name}\"")));
        assert!(is_compared || TIMES.contains(&name), "{name} {place}");
    }
}
