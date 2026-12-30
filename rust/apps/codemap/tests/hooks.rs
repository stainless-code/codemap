//! Git sets variables for its hooks, and people set some on purpose.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use tempfile::TempDir;

struct Repository {
    folder: TempDir,
    root: PathBuf,
}

fn run(program: &str, root: &Path, args: &[&str], variables: &[(&str, &str)]) -> String {
    let mut command = Command::new(program);
    for (name, _) in std::env::vars_os() {
        let name = name.to_string_lossy().into_owned();
        if name.starts_with("GIT_") || name.starts_with("CODEMAP_") {
            command.env_remove(name);
        }
    }
    let output =
        command.current_dir(root).args(args).envs(variables.iter().copied()).output().unwrap();
    let error = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{program} {args:?} with {variables:?}: {error}");
    String::from_utf8(output.stdout).unwrap()
}

impl Repository {
    /// With two commits, an edit and a new file.
    fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap().join("project");
        fs::create_dir(&root).unwrap();
        let repository = Self { folder, root };
        repository.git(&["init", "-q"]);
        repository.write(".gitignore", ".codemap/\n");
        for text in ["export const one = 1;\n", "export const two = 2;\n"] {
            repository.write("a.ts", text);
            repository.git(&["add", "-A"]);
            repository.git(&["commit", "-q", "-m", "change"]);
        }
        repository.write("a.ts", "export const three = 3;\n");
        repository.write("new.ts", "export const fresh = 1;\n");
        repository
    }

    fn write(&self, path: &str, text: &str) {
        fs::write(self.root.join(path), text).unwrap();
    }

    fn git(&self, args: &[&str]) {
        let settings = ["user.name=t", "user.email=t@example.com", "commit.gpgsign=false"];
        let settings = settings.iter().flat_map(|setting| ["-c", setting]);
        let args: Vec<&str> = settings.chain(args.iter().copied()).collect();
        run("git", &self.root, &args, &[]);
    }

    /// The files of the index, those that changed, and how often `a.ts` did.
    fn answers(&self, variables: &[(&str, &str)]) -> [String; 3] {
        let files = "SELECT group_concat(path, ' ' ORDER BY path) AS found FROM files";
        let churn = "SELECT commit_count AS found FROM file_churn WHERE file_path = 'a.ts'";
        [
            &["query", "--json", files][..],
            &["query", "--json", "--changed-since", "HEAD~1", "SELECT path AS found FROM files"],
            &["query", "--json", churn],
        ]
        .map(|args| {
            let rows = run(env!("CARGO_BIN_EXE_codemap"), &self.root, args, variables);
            let rows: Vec<Value> = serde_json::from_str(&rows).unwrap();
            let mut found: Vec<String> = rows
                .iter()
                .map(|row| {
                    row["found"].as_str().map_or_else(|| row["found"].to_string(), Into::into)
                })
                .collect();
            found.sort_unstable();
            found.join(" ")
        })
    }
}

#[test]
fn a_hook_of_another_repository_changes_no_answer() {
    let repository = Repository::new();
    let other = Repository::new();
    other.write("a.ts", "");
    let place = |path: &str| other.root.join(path).to_str().unwrap().to_owned();
    let places = ["", ".git", ".git/index", ".git/objects"].map(place);
    let [top, git_dir, index, objects] = places.each_ref().map(String::as_str);
    let expected = ["a.ts new.ts", "a.ts new.ts", "2"];
    for variables in [
        &[][..],
        &[("GIT_DIR", git_dir)],
        &[("GIT_DIR", git_dir), ("GIT_WORK_TREE", top)],
        &[("GIT_WORK_TREE", top)],
        &[("GIT_INDEX_FILE", index), ("GIT_PREFIX", "src/")],
        &[("GIT_COMMON_DIR", git_dir), ("GIT_OBJECT_DIRECTORY", objects)],
    ] {
        // There is none the first time.
        drop(fs::remove_dir_all(repository.root.join(".codemap")));
        assert_eq!(repository.answers(variables), expected, "{variables:?}");
    }
}

#[test]
fn what_somebody_sets_for_git_counts() {
    let repository = Repository::new();
    let ignored = repository.folder.path().join("ignored");
    fs::write(&ignored, "new.ts\n").unwrap();
    let ignored = ignored.to_str().unwrap();
    let variables = [
        ("GIT_CONFIG_COUNT", "1"),
        ("GIT_CONFIG_KEY_0", "core.excludesFile"),
        ("GIT_CONFIG_VALUE_0", ignored),
    ];
    assert_eq!(repository.answers(&variables), ["a.ts", "a.ts", "2"]);
}

#[test]
fn a_repository_can_be_in_another_place_than_its_files() {
    let repository = Repository::new();
    let apart = repository.root.with_file_name("apart.git");
    fs::rename(repository.root.join(".git"), &apart).unwrap();
    let top = repository.root.to_str().unwrap();
    for pair in [[apart.to_str().unwrap(), top], ["../apart.git", "."]] {
        let variables = [("GIT_DIR", pair[0]), ("GIT_WORK_TREE", pair[1])];
        assert_eq!(repository.answers(&variables), ["a.ts new.ts", "a.ts new.ts", "2"]);
    }
}
