//! `file_churn` from the history of Git, as commits come, go and get older.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::PathBuf;
use std::process::Command;

use serde_json::{Value, json};
use tempfile::TempDir;

/// 2026-06-01, 12:00
const FIRST_DAY: i64 = 1_780_315_200;

struct Project {
    _folder: TempDir,
    root: PathBuf,
    day: i64,
}

impl Project {
    fn new(settings: &str) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let project = Self { _folder: folder, root, day: 0 };
        project.git(&["init", "-q", "-b", "main"]);
        project.write(".gitignore", ".codemap/\n");
        project.write(".codemap/config.json", settings);
        project
    }

    fn write(&self, path: &str, text: &str) {
        let path = self.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    /// What it prints, and its notes.
    fn run(&self, program: &str, args: &[&str]) -> (String, String) {
        let mut command = Command::new(program);
        for (name, _) in std::env::vars_os() {
            let name = name.to_string_lossy().into_owned();
            if name.starts_with("GIT_") || name.starts_with("CODEMAP_") {
                command.env_remove(name);
            }
        }
        let date = format!("{} +0000", FIRST_DAY + self.day * 86_400);
        command.env("GIT_AUTHOR_DATE", &date).env("GIT_COMMITTER_DATE", &date);
        let output = command.current_dir(&self.root).args(args).output().unwrap();
        let notes = String::from_utf8(output.stderr).unwrap();
        assert!(output.status.success(), "{program} {args:?}: {notes}");
        (String::from_utf8(output.stdout).unwrap(), notes)
    }

    fn git(&self, args: &[&str]) {
        let settings = ["user.name=t", "user.email=t@example.com", "commit.gpgsign=false"];
        let settings = settings.iter().flat_map(|setting| ["-c", setting]);
        self.run("git", &settings.chain(args.iter().copied()).collect::<Vec<_>>());
    }

    fn commit(&self, path: &str, text: &str) {
        self.write(path, text);
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "change"]);
    }

    fn churn(&self, columns: &str) -> Value {
        self.churn_with_notes(columns).0
    }

    fn churn_with_notes(&self, columns: &str) -> (Value, String) {
        let sql = format!("SELECT {columns} FROM file_churn ORDER BY file_path");
        let (rows, notes) = self.run(env!("CARGO_BIN_EXE_codemap"), &["query", "--json", &sql]);
        (serde_json::from_str(&rows).unwrap(), notes)
    }

    fn index_again(&self) {
        self.run(env!("CARGO_BIN_EXE_codemap"), &["--full"]);
    }
}

/// What happens, and how.
type Step = (&'static str, fn(&Project));

#[test]
fn an_update_counts_what_a_new_index_counts() {
    const ALL: &str = "file_path, commit_count, weighted_commits, lines_added, lines_removed,
                       last_commit_at, churn_trend, commit_days";
    let mut project = Project::new(r#"{"churn":{"lines":true}}"#);
    project.write("src/b.ts", "1;\n");
    project.write("src/[id]/c.ts", "1;\n");
    project.commit("src/a.ts", "1;\n");
    assert_eq!(project.churn("commit_count").as_array().unwrap().len(), 3);

    let steps: [Step; 9] = [
        ("a commit", |project| project.commit("src/a.ts", "2;\n")),
        ("a folder in brackets", |project| project.commit("src/[id]/c.ts", "2;\n")),
        ("an amended commit", |project| {
            project.git(&["reset", "-q", "--soft", "HEAD~1"]);
            project.commit("src/b.ts", "2;\n");
        }),
        ("a renamed file", |project| {
            project.git(&["mv", "src/b.ts", "src/new.ts"]);
            project.git(&["commit", "-q", "-m", "rename"]);
        }),
        ("another branch", |project| {
            project.git(&["checkout", "-q", "-b", "other", "HEAD~2"]);
            project.commit("src/b.ts", "3;\n");
        }),
        ("a merge", |project| project.git(&["merge", "-q", "-s", "ours", "-m", "m", "@{-1}"])),
        ("a dropped commit", |project| project.git(&["reset", "-q", "--hard", "HEAD~1"])),
        ("a merge with the same change on both sides", |project| {
            project.git(&["checkout", "-q", "-b", "side"]);
            project.commit("src/a.ts", "same;\n");
            project.git(&["checkout", "-q", "-"]);
            project.write("src/[id]/c.ts", "main;\n");
            project.commit("src/a.ts", "same;\n");
            project.git(&["merge", "-q", "-m", "m", "side"]);
        }),
        ("a commit without code", |project| project.commit("notes.txt", "notes\n")),
    ];
    for (step, take) in steps {
        project.day += 17;
        take(&project);
        let updated = project.churn(ALL);
        project.index_again();
        assert_eq!(updated, project.churn(ALL), "{step}");
    }
}

#[test]
fn a_commit_counts_less_the_older_it_is() {
    let mut project = Project::new("{}");
    let weights = "file_path, weighted_commits, churn_trend";
    project.commit("b.ts", "1;\n");
    project.day = 90;
    project.commit("a.ts", "1;\n");
    let row = |path: &str, weight: Value| json!({ "file_path": path, "weighted_commits": weight, "churn_trend": null });
    assert_eq!(project.churn(weights), json!([row("a.ts", json!(1)), row("b.ts", json!(0.5))]));

    project.day = 180;
    project.commit("notes.txt", "");
    assert_eq!(project.churn(weights), json!([row("a.ts", json!(0.5)), row("b.ts", json!(0.25))]));
}

#[test]
fn a_trend_changes_with_the_time() {
    let mut project = Project::new("{}");
    let trend = |project: &Project| project.churn("churn_trend")[0]["churn_trend"].clone();
    for text in ["1;\n", "2;\n", "3;\n"] {
        project.commit("b.ts", text);
    }
    assert_eq!(trend(&project), Value::Null, "three commits say too little");
    project.commit("b.ts", "4;\n");
    assert_eq!(trend(&project), "accelerating");
    project.day = 46;
    project.commit("notes.txt", "");
    assert_eq!(trend(&project), "cooling");
}

#[test]
fn only_commits_after_a_ref_count() {
    let project = Project::new(r#"{"churn":{"since":"HEAD~1"}}"#);
    let counts = |project: &Project| project.churn("file_path, commit_count");
    for text in ["1;\n", "2;\n", "3;\n"] {
        project.commit("a.ts", text);
    }
    assert_eq!(counts(&project), json!([{ "file_path": "a.ts", "commit_count": 1 }]));
    project.commit("b.ts", "1;\n");
    assert_eq!(counts(&project), json!([{ "file_path": "b.ts", "commit_count": 1 }]));
}

const COUNTS: &str = "file_path, commit_count, source";

fn count(path: &str, commits: i64, source: &str) -> Value {
    json!({ "file_path": path, "commit_count": commits, "source": source })
}

fn churn_file(rows: &[(&str, i64)]) -> String {
    let rows = rows.iter().map(|(path, commits)| {
        json!({ "file_path": path, "commit_count": commits, "weighted_commits": 2.5 })
    });
    rows.collect::<Value>().to_string()
}

#[test]
fn a_churn_file_names_files_in_any_spelling() {
    let project = Project::new(r#"{"churn":{"file":"churn.json"}}"#);
    for name in ["b.ts", "c.ts"] {
        project.write(&format!("src/{name}"), "1;\n");
    }
    project.commit("src/a.ts", "1;\n");
    let full = project.root.join("src/a.ts");
    project.write(
        "churn.json",
        &churn_file(&[
            (full.to_str().unwrap(), 1),
            ("./src/b.ts", 2),
            ("src\\c.ts", 3),
            ("../outside.ts", 4),
            ("src/a.ts", 5),
            ("src/not-indexed.ts", 6),
        ]),
    );
    let row = |path, commits| count(path, commits, "config");
    assert_eq!(
        project.churn(COUNTS),
        json!([row("src/a.ts", 1), row("src/b.ts", 2), row("src/c.ts", 3)])
    );
}

#[test]
fn a_churn_file_that_cannot_be_used_has_a_reason() {
    let project = Project::new(r#"{"churn":{"file":"churn.json"}}"#);
    project.write(".gitignore", ".codemap/\nchurn.json\n");
    let good = churn_file(&[("a.ts", 42)]);
    project.write("churn.json", &good);
    project.commit("a.ts", "1;\n");
    let no_trend = good.replace('}', r#","churn_trend":"spiking"}"#);
    for (text, reason, rows) in [
        ("[]", "at least one row", count("a.ts", 1, "git")),
        ("SECRET, not JSON", "not valid JSON", count("a.ts", 1, "git")),
        (&*no_trend, "churn_trend must be accelerating", count("a.ts", 1, "git")),
        (&*churn_file(&[("../a.ts", 2)]), "outside the project root", count("a.ts", 1, "git")),
        (&*churn_file(&[("b.ts", 2)]), "no rows for indexed files", count("a.ts", 42, "config")),
    ] {
        project.write("churn.json", &good);
        assert_eq!(project.churn(COUNTS), json!([count("a.ts", 42, "config")]));
        project.write("churn.json", text);
        let (found, notes) = project.churn_with_notes(COUNTS);
        assert_eq!(found, json!([rows]), "{text}");
        assert!(notes.contains(reason) && !notes.contains("SECRET"), "{text}: {notes}");
    }
}

/// #623: which files change often and are badly tested?
#[test]
fn files_that_change_and_no_test_reaches_come_first() {
    let mut project = Project::new("{}");
    let code = |number: i32| {
        let name = "export function f(a: number) {";
        format!("{name}\n  if (a > {number}) return 1;\n  if (a < 0) return 2;\n  return 3;\n}}\n")
    };
    for number in 1..=4 {
        project.day += 1;
        for file in ["often.ts", "tested.ts", "unknown.ts", "often.test.ts"] {
            project.write(file, &code(number));
        }
        if number == 1 {
            project.write("once.ts", &code(number));
            project.write("types.ts", "export type A = 1;\n");
        }
        project.git(&["add", "-A"]);
        project.git(&["commit", "-qm", "change"]);
    }
    let codemap = env!("CARGO_BIN_EXE_codemap");
    project.run(codemap, &["--full"]);
    let ask = ["query", "--json", "--recipe", "files-by-untested-churn"];
    let (rows, notes) = project.run(codemap, &ask);
    assert_eq!(rows.trim_ascii(), "[]");
    assert!(notes.contains("No coverage data is loaded") && !notes.contains("ranked"), "{notes}");

    let record = |file: &str, hits: [u8; 3]| {
        let lines: Vec<String> =
            (2..).zip(hits).map(|(line, hit)| format!("DA:{line},{hit}\n")).collect();
        format!("SF:{file}\n{}end_of_record\n", lines.concat())
    };
    let report = [
        record("tested.ts", [1, 1, 1]),
        record("once.ts", [0, 0, 0]),
        record("often.ts", [1, 0, 0]),
        record("often.test.ts", [0, 0, 0]),
    ];
    project.write("lcov.info", &report.concat());
    project.run(codemap, &["ingest-coverage", "lcov.info"]);
    let (rows, notes) = project.run(codemap, &ask);
    let rows: Vec<Value> = serde_json::from_str(&rows).unwrap();
    let seen: Vec<Value> = rows
        .iter()
        .map(|row| json!([row["file_path"], row["coverage_pct"], row["max_complexity"]]))
        .collect();
    let expected =
        [json!(["often.ts", 33.33, 3]), json!(["once.ts", 0, 3]), json!(["tested.ts", 100, 3])];
    assert_eq!(json!(seen).to_string().replace(".0,", ","), json!(expected).to_string());
    assert_eq!(rows[2]["untested_churn_score"].as_f64(), Some(0.0));
    let missing = "1 file is not in the loaded coverage, so it can't be ranked. That is not the same as 0 %. Most changes and branches first: unknown.ts.";
    assert!(notes.contains(missing), "{notes}");
}
