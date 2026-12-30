//! The questions in `fixtures/golden/scenarios.json`, each with the rows that
//! have to come back. `scripts/query-golden.ts` asks the TypeScript version.
//! `golden/` holds the answers that are better here, `UPDATE_BETTER=1` writes them.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::path::{Path, PathBuf};
use std::process::Command;
use std::{env, fs, thread};

use serde::Deserialize;
use serde_json::{Map, Value, json};

const BETTER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/golden");

#[derive(Deserialize)]
struct Golden {
    setup: Vec<Step>,
    scenarios: Vec<Scenario>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Step {
    IngestCoverage { path: String },
    ClearCoverage,
    SeedFileChurn { path: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scenario {
    id: String,
    sql: Option<String>,
    recipe: Option<String>,
    #[serde(default)]
    params: Map<String, Value>,
    r#match: Option<Match>,
    #[serde(default)]
    pre_setup: Vec<Step>,
}

/// Without it, the rows are in a file of their own.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Match {
    EveryRowFieldEquals { field: String, value: Value },
}

struct Project(PathBuf);

impl Project {
    fn run(&self, args: &[&str]) -> String {
        let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
            .current_dir(&self.0)
            .env_remove("CODEMAP_ROOT")
            .env_remove("CODEMAP_STATE_DIR")
            .args(args)
            .output()
            .unwrap();
        let (out, err) =
            (String::from_utf8(output.stdout).unwrap(), String::from_utf8(output.stderr).unwrap());
        assert!(output.status.success(), "{args:?}: {out}{err}");
        out
    }

    fn set_up(&self, steps: &[Step]) {
        for step in steps {
            match step {
                Step::IngestCoverage { path } => drop(self.run(&["ingest-coverage", path])),
                Step::ClearCoverage => {
                    let db = codemap_db::open(&self.0.join(".codemap/index.db")).unwrap();
                    db.execute_batch("DELETE FROM coverage").unwrap();
                }
                Step::SeedFileChurn { path } => {
                    let file = self.0.join(".codemap/config.json");
                    let text = fs::read_to_string(&file).unwrap();
                    let mut config: Value = serde_json::from_str(&text).unwrap();
                    config["churn"] = json!({ "file": path });
                    fs::write(file, config.to_string()).unwrap();
                    self.run(&["--full"]);
                }
            }
        }
    }

    fn ask(&self, scenario: &Scenario) -> Value {
        let mut args = vec!["query", "--json"];
        let params: Vec<String> = scenario
            .params
            .iter()
            .map(|(name, value)| {
                let value = value.as_str().map_or_else(|| value.to_string(), str::to_owned);
                format!("--params={name}={value}")
            })
            .collect();
        args.extend(params.iter().map(String::as_str));
        match (&scenario.recipe, &scenario.sql) {
            (Some(recipe), None) => args.extend(["--recipe", recipe]),
            (None, Some(sql)) => args.push(sql),
            _ => panic!("{} needs SQL or a recipe", scenario.id),
        }
        serde_json::from_str(&self.run(&args)).unwrap()
    }
}

fn read(file: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(file).unwrap()).unwrap()
}

fn write_better(file: &Path, same: &Value, rows: &Value) {
    if rows != same {
        fs::write(file, serde_json::to_string_pretty(rows).unwrap() + "\n").unwrap();
    } else if file.exists() {
        fs::remove_file(file).unwrap();
    }
}

fn copy(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let (from, to) = (entry.path(), to.join(entry.file_name()));
        // Somebody may have indexed the original.
        if entry.file_name().to_string_lossy().starts_with("index.db") {
            continue;
        }
        if entry.file_type().unwrap().is_dir() {
            copy(&from, &to);
        } else {
            fs::copy(from, to).unwrap();
        }
    }
}

fn git(folder: &Path, args: &[&str]) {
    let status = Command::new("git").current_dir(folder).args(args).status().unwrap();
    assert!(status.success(), "git {args:?}");
}

#[test]
fn golden_questions_have_their_rows() {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures");
    let text = fs::read_to_string(fixtures.join("golden/scenarios.json")).unwrap();
    let Golden { setup, scenarios } = serde_json::from_str(&text).unwrap();
    let folder = tempfile::tempdir().unwrap();
    // The one package that is installed for the fixture.
    let zod = folder.path().join("node_modules/zod");
    fs::create_dir_all(&zod).unwrap();
    fs::write(zod.join("package.json"), r#"{"name":"zod","version":"4.0.0"}"#).unwrap();
    let project = Project(folder.path().join("minimal"));
    copy(&fixtures.join("minimal"), &project.0);
    // Tracked files count, also in folders such as `coverage`.
    git(&project.0, &["init", "-q"]);
    git(&project.0, &["add", "--force", "."]);
    git(&project.0, &["-c", "user.name=a", "-c", "user.email=a@b.c", "commit", "-q", "-m", "a"]);
    project.run(&["--full"]);
    project.set_up(&setup);

    let (changing, others): (Vec<_>, Vec<_>) =
        scenarios.iter().partition(|scenario| !scenario.pre_setup.is_empty());
    let answer = |scenario: &Scenario| {
        let rows = project.ask(scenario);
        let is_right = match &scenario.r#match {
            Some(Match::EveryRowFieldEquals { field, value }) => {
                rows.as_array().unwrap().iter().all(|row| row[field] == *value)
            }
            None => {
                let file = format!("{}.json", scenario.id);
                let better = Path::new(BETTER).join(&file);
                let same = read(&fixtures.join("golden/minimal").join(file));
                if env::var_os("UPDATE_BETTER").is_some() {
                    write_better(&better, &same, &rows);
                }
                if better.exists() {
                    let better = read(&better);
                    assert_ne!(better, same, "{} isn't better", scenario.id);
                    rows == better
                } else {
                    rows == same
                }
            }
        };
        (!is_right).then(|| format!("{}: {rows}", scenario.id))
    };
    let answers = |scenarios: &[&Scenario]| -> Vec<String> {
        scenarios.iter().filter_map(|scenario| answer(scenario)).collect()
    };
    let mut wrong: Vec<String> = thread::scope(|scope| {
        let (first, second) = others.split_at(others.len() / 2);
        let first = scope.spawn(|| answers(first));
        let mut wrong = answers(second);
        wrong.extend(first.join().unwrap());
        wrong
    });
    for scenario in changing {
        project.set_up(&scenario.pre_setup);
        wrong.extend(answer(scenario));
        project.set_up(&setup);
    }
    assert!(wrong.is_empty(), "{} of {}\n{}", wrong.len(), scenarios.len(), wrong.join("\n"));
}
