//! `codemap watch` and the watcher of the servers: what a person changes gets
//! into the index while nobody asks.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

const START: [(&str, &str); 3] =
    [("src/a.ts", "a"), ("src/lib/b.ts", "b"), ("src/lib/deep/c.ts", "c")];

struct Watching {
    folder: TempDir,
    process: Child,
    log: Receiver<String>,
    said: Vec<String>,
}

impl Watching {
    fn new(prepare: impl FnOnce(&Path)) -> Self {
        let folder = tempfile::tempdir().unwrap();
        for (path, name) in START {
            write(folder.path(), path, &format!("export const {name} = 1;\n"));
        }
        prepare(folder.path());
        Self::start(folder, &["watch"])
    }

    fn start(folder: TempDir, args: &[&str]) -> Self {
        let mut process = codemap(folder.path())
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let (say, log) = mpsc::channel();
        let errors = BufReader::new(process.stderr.take().unwrap());
        thread::spawn(move || {
            errors.lines().map_while(Result::ok).try_for_each(|line| say.send(line))
        });
        let mut watching = Self { folder, process, log, said: Vec::new() };
        watching.wait_for("prime catch-up");
        // macOS also reports what happened just before.
        watching.settle();
        watching.said.clear();
        watching
    }

    fn wait_for(&mut self, text: &str) {
        let end = Instant::now() + Duration::from_secs(20);
        while !self.said.iter().any(|line| line.contains(text)) {
            let line = self.log.recv_timeout(end.saturating_duration_since(Instant::now()));
            self.said.push(line.unwrap_or_else(|_| panic!("no \"{text}\" in {:?}", self.said)));
        }
    }

    fn settle(&mut self) {
        while let Ok(line) = self.log.recv_timeout(Duration::from_millis(900)) {
            self.said.push(line);
        }
    }

    fn root(&self) -> &Path {
        self.folder.path()
    }

    fn path(&self, path: &str) -> PathBuf {
        self.root().join(path)
    }

    fn write(&self, path: &str, text: &str) {
        write(self.root(), path, text);
    }

    /// The files and what they declare, without looking at them again.
    fn indexed(&self) -> Vec<(String, String)> {
        let sql = "SELECT path, (SELECT group_concat(name) FROM symbols WHERE file_path = path) AS names FROM files ORDER BY path";
        let asked = codemap(self.root()).args(["query", "--json", "--no-auto-index", sql]).output();
        let rows: Value = serde_json::from_slice(&asked.unwrap().stdout).unwrap();
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let rows = rows.as_array().unwrap_or_else(|| panic!("{rows}, {:?}", self.said)).iter();
        rows.map(|row| (text(&row["path"]), text(&row["names"]))).collect()
    }

    /// Waits until the index has exactly this, and gives how many runs it took.
    fn becomes(&mut self, expected: &[(&str, &str)]) -> usize {
        let end = Instant::now() + Duration::from_secs(20);
        let is_there = |indexed: &[(String, String)]| {
            let indexed = indexed.iter().map(|(path, names)| (&**path, &**names));
            indexed.eq(expected.iter().copied())
        };
        loop {
            let indexed = self.indexed();
            if is_there(&indexed) {
                break;
            }
            assert!(Instant::now() < end, "{indexed:?}\nshould be {expected:?}\n{:?}", self.said);
            thread::sleep(Duration::from_millis(50));
        }
        self.settle();
        assert!(is_there(&self.indexed()), "it didn't stay so: {:?}", self.indexed());
        let runs = self.said.iter().filter(|line| line.contains("reindex")).count();
        self.said.clear();
        runs
    }
}

impl Drop for Watching {
    fn drop(&mut self) {
        drop(self.process.kill());
        drop(self.process.wait());
    }
}

fn codemap(root: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
    command.args(["--root", root.to_str().unwrap()]);
    for name in ["CODEMAP_ROOT", "CODEMAP_STATE_DIR", "CODEMAP_WATCH"] {
        command.env_remove(name);
    }
    command
}

fn write(root: &Path, path: &str, text: &str) {
    fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
    fs::write(root.join(path), text).unwrap();
}

fn git(root: &Path, args: &[&str]) {
    let author = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
    let done = Command::new("git").current_dir(root).args(author).args(args).output().unwrap();
    assert!(done.status.success(), "{done:?}");
}

fn repository(rules: &str) -> impl FnOnce(&Path) {
    let rules = format!(".codemap/\n{rules}");
    move |root| {
        write(root, ".gitignore", &rules);
        git(root, &["init", "-q", "-b", "main"]);
        git(root, &["add", "-A"]);
        git(root, &["commit", "-qm", "one"]);
    }
}

#[test]
fn changes_reach_the_index() {
    let mut watching = Watching::new(|_| {});
    let path = |watching: &Watching, name: &str| watching.path(name);
    assert_eq!(watching.becomes(&START), 0);

    watching.write("src/x/y/n.ts", "export const n = 1;\n");
    let with_new = [START[0], START[1], START[2], ("src/x/y/n.ts", "n")];
    assert_eq!(watching.becomes(&with_new), 1);

    watching.write("src/a.ts.tmp.1", "export const saved = 1;\n");
    fs::rename(path(&watching, "src/a.ts.tmp.1"), path(&watching, "src/a.ts")).unwrap();
    let saved = [("src/a.ts", "saved"), START[1], START[2], ("src/x/y/n.ts", "n")];
    assert_eq!(watching.becomes(&saved), 1);

    fs::remove_file(path(&watching, "src/a.ts")).unwrap();
    fs::rename(path(&watching, "src/lib"), path(&watching, "moved")).unwrap();
    let moved = [("moved/b.ts", "b"), ("moved/deep/c.ts", "c"), ("src/x/y/n.ts", "n")];
    assert_eq!(watching.becomes(&moved), 1);

    fs::remove_dir_all(path(&watching, "moved")).unwrap();
    watching.becomes(&[("src/x/y/n.ts", "n")]);
}

#[test]
fn a_branch_switch_is_one_run() {
    let names: Vec<(String, String)> =
        (100..800).map(|n| (format!("src/many/m{n}.ts"), format!("m{n}"))).collect();
    let many: Vec<(&str, &str)> = names.iter().map(|(path, name)| (&**path, &**name)).collect();
    let mut watching = Watching::new(|root| {
        repository("")(root);
        git(root, &["checkout", "-qb", "other"]);
        for (path, name) in &names {
            write(root, path, &format!("export const {name} = 1;\n"));
        }
        fs::remove_dir_all(root.join("src/lib")).unwrap();
        git(root, &["add", "-A"]);
        git(root, &["commit", "-qm", "two"]);
        git(root, &["checkout", "-q", "main"]);
    });
    git(watching.root(), &["checkout", "-q", "other"]);
    let other = [&[START[0]][..], &many].concat();
    assert_eq!(watching.becomes(&other), 1);
    git(watching.root(), &["checkout", "-q", "main"]);
    assert_eq!(watching.becomes(&START), 1);
}

#[test]
fn what_git_ignores_starts_no_run() {
    let mut watching = Watching::new(repository("generated/\n"));
    watching.write("generated/deep/g.ts", "export const g = 1;\n");
    watching.settle();
    assert_eq!(watching.becomes(&START), 0);

    watching.write(".gitignore", ".codemap/\n");
    let all = [("generated/deep/g.ts", "g"), START[0], START[1], START[2]];
    assert_eq!(watching.becomes(&all), 1);
    watching.write("generated/deep/g.ts", "export const h = 1;\n");
    let all = [("generated/deep/g.ts", "h"), START[0], START[1], START[2]];
    assert_eq!(watching.becomes(&all), 1);
    watching.write(".gitignore", ".codemap/\ngenerated/\n");
    assert_eq!(watching.becomes(&START), 1);
}

#[test]
fn a_folder_called_build_counts_once_git_tracks_it() {
    let mut watching = Watching::new(repository(""));
    watching.write("build/out.ts", "export const out = 1;\n");
    watching.settle();
    assert_eq!(watching.becomes(&START), 0);
    git(watching.root(), &["add", "build/out.ts"]);
    let all = [("build/out.ts", "out"), START[0], START[1], START[2]];
    assert_eq!(watching.becomes(&all), 1);
}

#[test]
fn a_changed_config_counts_at_once_but_never_runs() {
    let mut watching = Watching::new(|_| {});
    watching.write(".codemap/config.json", r#"{ "include": ["src/*.ts"] }"#);
    watching.becomes(&START[..1]);
    fs::remove_file(watching.path(".codemap/config.json")).unwrap();
    let trace = watching.path("trace");
    let program = format!(
        "import fs from 'node:fs';\nfs.writeFileSync({trace:?}, '');\nexport default {{}};"
    );
    watching.write(".codemap/config.js", &program);
    watching.settle();
    assert!(!trace.exists(), "the config ran");
}

/// Not on Windows, which has no signal for it.
#[cfg(unix)]
#[test]
fn ends_when_it_is_told_to() {
    let mut watching = Watching::new(|_| {});
    let id = watching.process.id().to_string();
    assert!(Command::new("kill").arg(id).status().unwrap().success());
    let started = Instant::now();
    assert!(watching.process.wait().unwrap().success());
    assert!(started.elapsed() < Duration::from_secs(2));
}

#[test]
fn a_server_says_what_its_watcher_does() {
    let folder = tempfile::tempdir().unwrap();
    write(folder.path(), "src/a.ts", "export const a = 1;\n");
    let mut watching = Watching::start(folder, &["mcp"]);
    let mut input = watching.process.stdin.take().unwrap();
    let mut output = BufReader::new(watching.process.stdout.take().unwrap());
    watching.write("src/a.ts", "export const b = 1;\n");
    watching.becomes(&[("src/a.ts", "b")]);

    let params = json!({ "name": "show", "arguments": { "name": "b" } });
    writeln!(
        input,
        "{}",
        json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params })
    )
    .unwrap();
    let mut line = String::new();
    output.read_line(&mut line).unwrap();
    let answer: Value = serde_json::from_str(&line).unwrap();
    let answer: Value =
        serde_json::from_str(answer["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(answer["matches"][0]["name"], "b");
    assert_eq!(answer["index_freshness"]["watch_active"], true);
    assert_eq!(answer["index_freshness"]["pending_sync"], false);
}

#[test]
fn an_edit_during_a_failure_is_not_forgotten() {
    let mut watching = Watching::new(|_| {});
    let version = |watching: &Watching, version: &str| {
        let db = codemap_db::open(&watching.path(".codemap/index.db")).unwrap();
        codemap_db::set_meta(&db, "schema_version", version).unwrap();
    };
    version(&watching, "99999");
    watching.write("src/a.ts", "export const edited = 1;\n");
    watching.wait_for("reindex failed");

    // Nothing in the project changes any more.
    version(&watching, codemap_db::SCHEMA_VERSION.trim_ascii());
    watching.becomes(&[("src/a.ts", "edited"), START[1], START[2]]);
}

#[test]
fn nobody_watches_when_it_is_turned_off() {
    let folder = tempfile::tempdir().unwrap();
    for off in ["0", "false"] {
        let run = codemap(folder.path()).arg("watch").env("CODEMAP_WATCH", off).output().unwrap();
        assert_eq!(run.status.code(), Some(1));
        let said = String::from_utf8(run.stderr).unwrap();
        assert!(said.contains("codemap watch: watcher disabled"), "{said}");
    }
    // It was an option once.
    let mut run = codemap(folder.path());
    let run = run.args(["mcp", "--no-watch", "--watch"]).stdin(Stdio::null()).output().unwrap();
    assert!(run.status.success());
    let said = String::from_utf8(run.stderr).unwrap();
    assert!(said.contains("codemap mcp: \"--watch\" has no effect any more."), "{said}");
}

/// Agents put their worktrees there, and only tell Git about it in this clone.
#[test]
fn rules_that_only_this_clone_has_count_too() {
    let mut watching = Watching::new(|root| {
        repository("")(root);
        write(root, ".git/info/exclude", "agents/\n");
        write(root, "agents/one/copy.ts", "export const copy = 1;\n");
    });
    assert_eq!(watching.becomes(&START), 0);
    watching.write("agents/one/copy.ts", "export const copy = 2;\n");
    watching.write("agents/two/new.ts", "export const fresh = 1;\n");
    // The first time, only a look can tell that they don't count.
    watching.settle();
    watching.write("agents/two/new.ts", "export const fresh = 2;\n");
    watching.settle();
    assert_eq!(watching.becomes(&START), 0);
}
