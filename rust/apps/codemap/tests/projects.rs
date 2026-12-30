//! Runs the program on small projects. What it has to say and to store comes
//! from the TypeScript version, which gets the same projects in
//! `src/project-cases.test.ts`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::path::{Path, PathBuf};

use project::{Answer, Step, codemap};
use serde::Deserialize;
use serde_json::{Value, json};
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
    let cases: Vec<Case> = serde_json::from_str(CASES).unwrap();
    let mut wrong = Vec::new();
    for case in &cases {
        if cfg!(windows) && case.steps.iter().any(|step| !step.link.is_empty()) {
            continue;
        }
        let (_folder, root) = prepare(case);
        let is = index(&root, case);
        for (part, should) in case.is.as_object().unwrap() {
            for (is, should) in differences(&is[part], should) {
                let name = &case.name;
                wrong.push(format!("{name}: {part}\n  is     {is}\n  should {should}"));
            }
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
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
        WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite%'
          AND t.name NOT IN ('query_baselines', 'coverage', 'recipe_recency')";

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
