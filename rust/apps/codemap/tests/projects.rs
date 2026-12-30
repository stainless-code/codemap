//! Runs the program on small projects. What it has to say and to store comes
//! from the TypeScript version, which gets the same projects in
//! `src/project-cases.test.ts`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};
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

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Step {
    git: Option<Vec<String>>,
    write: BTreeMap<String, Content>,
    link: BTreeMap<String, String>,
    delete: Vec<String>,
    commit_all_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Content {
    Text(String),
    Repeated(String, usize),
    Bytes { hex: String },
}

impl Content {
    fn bytes(&self) -> Vec<u8> {
        match self {
            Self::Text(text) => text.clone().into_bytes(),
            Self::Repeated(text, times) => text.repeat(*times).into_bytes(),
            Self::Bytes { hex } => (0..hex.len())
                .step_by(2)
                .map(|at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap())
                .collect(),
        }
    }
}

/// Without what a hook, or the person who runs the tests, has set.
fn command(program: &str, folder: &Path, date: &str) -> Command {
    let mut command = Command::new(program);
    command.current_dir(folder).env_remove("CODEMAP_STATE_DIR").env_remove("CODEMAP_ROOT");
    for (name, _) in std::env::vars_os() {
        if name.to_string_lossy().starts_with("GIT_") {
            command.env_remove(name);
        }
    }
    for role in ["AUTHOR", "COMMITTER"] {
        command
            .env(format!("GIT_{role}_NAME"), "Test")
            .env(format!("GIT_{role}_EMAIL"), "test@example.com")
            .env(format!("GIT_{role}_DATE"), date);
    }
    command
}

fn git(folder: &Path, args: &[&str], date: &str) {
    let output = command("git", folder, date).args(args).output().unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
}

fn place(top: &Path, path: &str) -> PathBuf {
    let place = top.join(path);
    fs::create_dir_all(place.parent().unwrap()).unwrap();
    place
}

fn prepare(case: &Case) -> (TempDir, PathBuf) {
    const DATE: &str = "2026-01-01T00:00:00Z";
    let folder = tempfile::tempdir().unwrap();
    let top = dunce::canonicalize(folder.path()).unwrap();
    if !case.has_no_git {
        git(&top, &["init", "-q", "-b", "main"], DATE);
        git(&top, &["config", "commit.gpgsign", "false"], DATE);
    }
    for step in &case.steps {
        for (path, content) in &step.write {
            fs::write(place(&top, path), content.bytes()).unwrap();
        }
        for (path, target) in &step.link {
            link(target, &place(&top, path));
        }
        for path in &step.delete {
            fs::remove_file(top.join(path)).unwrap();
        }
        if let Some(args) = &step.git {
            git(&top, &args.iter().map(String::as_str).collect::<Vec<_>>(), DATE);
        }
        if let Some(date) = &step.commit_all_at {
            git(&top, &["add", "-A"], date);
            git(&top, &["commit", "-q", "-m", "change"], date);
        }
    }
    let root = if case.project_folder.is_empty() { top } else { top.join(&case.project_folder) };
    (folder, root)
}

#[cfg(unix)]
fn link(target: &str, place: &Path) {
    std::os::unix::fs::symlink(target, place).unwrap();
}

#[cfg(not(unix))]
fn link(_: &str, _: &Path) {}

#[derive(Serialize)]
struct Answer {
    code: Option<i32>,
    out: String,
    err: String,
}

fn codemap(root: &Path, args: &[impl AsRef<str>]) -> Answer {
    let output = command(env!("CARGO_BIN_EXE_codemap"), root, "")
        .args(["--root", root.to_str().unwrap()])
        .args(args.iter().map(AsRef::as_ref))
        .output()
        .unwrap();
    Answer {
        code: output.status.code(),
        out: String::from_utf8(output.stdout).unwrap(),
        err: String::from_utf8(output.stderr).unwrap(),
    }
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
