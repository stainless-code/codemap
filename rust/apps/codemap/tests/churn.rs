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

    fn run(&self, program: &str, args: &[&str]) -> String {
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
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{program} {args:?}: {error}");
        String::from_utf8(output.stdout).unwrap()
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
        let sql = format!("SELECT {columns} FROM file_churn ORDER BY file_path");
        let rows = self.run(env!("CARGO_BIN_EXE_codemap"), &["query", "--json", &sql]);
        serde_json::from_str(&rows).unwrap()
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
