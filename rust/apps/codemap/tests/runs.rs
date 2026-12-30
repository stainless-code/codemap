//! Runs that are stopped, or that meet another one.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

const FILES: usize = 3000;

fn write_files(root: &Path, class: &str) {
    for index in 0..FILES {
        fs::write(root.join(format!("{index}.css")), format!(".{class}{index} {{ color: red }}\n"))
            .unwrap();
    }
}

fn codemap(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
    command
        .current_dir(root)
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .args(["--root", root.to_str().unwrap()])
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

fn text(output: &Output) -> String {
    let all = [output.stdout.as_slice(), output.stderr.as_slice()].concat();
    String::from_utf8(all).unwrap()
}

/// The start of all class names, with how many there are.
fn classes(root: &Path) -> String {
    let sql = "SELECT DISTINCT substr(name, 1, 3) AS start, count(*) OVER () AS n FROM css_classes";
    text(&codemap(root, &["query", "--no-auto-index", "--json", sql]).output().unwrap())
}

#[test]
fn a_run_that_is_killed_leaves_the_old_index() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let lock = root.join(".codemap/index.lock");
    write_files(root, "old");
    assert!(codemap(root, &["--full"]).status().unwrap().success());
    let old = classes(root);
    assert_eq!(old, format!("[{{\"start\":\"old\",\"n\":{FILES}}}]\n"));
    write_files(root, "new");

    for args in [&["--full"][..], &[]] {
        kill_halfway(root, args);
        assert_eq!(classes(root), old, "{args:?}");
    }

    let next = codemap(root, &["--full"]).output().unwrap();
    assert!(next.status.success());
    assert!(text(&next).contains("[codemap] removing stale index lock (pid "), "{}", text(&next));
    assert_eq!(classes(root), format!("[{{\"start\":\"new\",\"n\":{FILES}}}]\n"));
    assert!(!lock.exists());
}

/// Each version of the schema has tables and views that an older one lacks.
#[test]
fn an_index_of_an_older_version_is_made_again() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("a.ts"), "export function first() {}\n").unwrap();
    assert!(codemap(root, &["--full"]).status().unwrap().success());
    let index = codemap_db::open(&root.join(".codemap/index.db")).unwrap();
    index.execute_batch("DROP VIEW structure_only_files").unwrap();
    codemap_db::set_meta(&index, "schema_version", "54").unwrap();
    drop(index);

    fs::write(root.join("a.ts"), "export function second() {}\n").unwrap();
    let old = codemap(root, &["query", "--no-auto-index", "SELECT 1"]).output().unwrap();
    assert!(text(&old).contains("The index is from an older build. Run `codemap --full`."));

    let run = codemap(root, &[]).output().unwrap();
    assert!(run.status.success(), "{}", text(&run));
    assert!(text(&run).contains("Codemap (full rebuild)"), "{}", text(&run));
    let names = codemap(root, &["query", "--json", "SELECT name FROM symbols"]).output().unwrap();
    assert_eq!(text(&names), "[{\"name\":\"second\"}]\n");
}

/// It had the text of all files, which may have a password in it.
#[test]
fn an_old_index_stays_until_nobody_reads_it_and_leaves_what_was_saved() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let index = root.join(".codemap/index.db");
    fs::write(root.join("a.ts"), "export function first() {}\n").unwrap();
    assert!(codemap(root, &["--full"]).status().unwrap().success());
    assert!(
        codemap(root, &["query", "--save-baseline=mine", "SELECT 1"]).status().unwrap().success()
    );
    let reader = codemap_db::open(&index).unwrap();
    reader
        .execute_batch(
            "CREATE VIRTUAL TABLE source_fts USING fts5(file_path, content);
             INSERT INTO source_fts VALUES ('a.ts', 'an-old-password');
             UPDATE meta SET value = '45' WHERE key = 'schema_version';
             BEGIN; SELECT count(*) FROM source_fts;",
        )
        .unwrap();

    let refused = codemap(root, &[]).output().unwrap();
    assert_eq!(refused.status.code(), Some(1));
    let reason = "can't be removed, because another program is reading it. Stop that program";
    assert!(text(&refused).contains(reason), "{}", text(&refused));

    drop(reader);
    let run = codemap(root, &[]).output().unwrap();
    assert!(run.status.success(), "{}", text(&run));
    let sql = "SELECT (SELECT name FROM query_baselines) AS saved, name FROM symbols";
    let rows = codemap(root, &["query", "--json", sql]).output().unwrap();
    assert_eq!(text(&rows), "[{\"saved\":\"mine\",\"name\":\"first\"}]\n");
    for entry in fs::read_dir(root.join(".codemap")).unwrap().flatten() {
        let bytes = fs::read(entry.path()).unwrap_or_default();
        let has_text = bytes.windows(15).any(|part| part == b"an-old-password");
        assert!(!has_text, "{}", entry.path().display());
    }
}

#[test]
fn a_row_that_the_schema_refuses_ends_the_run_and_keeps_the_index() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::create_dir(root.join(".codemap")).unwrap();
    fs::write(root.join(".codemap/config.json"), r#"{"churn":{"file":"churn.json"}}"#).unwrap();
    fs::write(root.join("a.css"), ".old {}").unwrap();
    let write_churn = |commits: &str| {
        let rows = format!(r#"[{{"file_path":"a.css","commit_count":{commits}}}]"#);
        fs::write(root.join("churn.json"), rows).unwrap();
    };
    write_churn("2");
    assert!(codemap(root, &["--full"]).status().unwrap().success());
    fs::write(root.join("a.css"), ".new {}").unwrap();
    write_churn("1.5");

    let failed = codemap(root, &["--full"]).output().unwrap();

    assert_eq!(failed.status.code(), Some(1));
    let said = text(&failed);
    let reason = "cannot store REAL value in INTEGER column file_churn.commit_count";
    assert!(said.contains(reason), "{said}");
    assert_eq!(classes(root), "[{\"start\":\"old\",\"n\":1}]\n");
}

fn kill_halfway(root: &Path, args: &[&str]) {
    let lock = root.join(".codemap/index.lock");
    let mut run = codemap(root, args).spawn().unwrap();
    // The lock of a run that was killed before can still lie there.
    let of_this_run = format!("{{\"pid\":{},", run.id());
    // It has written rows as soon as it has finished some files.
    while !fs::read_to_string(&lock).is_ok_and(|lock| {
        lock.starts_with(&of_this_run)
            && lock.contains("\"files\"")
            && !lock.contains("\"done\":0,")
    }) {
        assert!(run.try_wait().unwrap().is_none(), "the run ended before it could be killed");
        thread::sleep(Duration::from_micros(200));
    }
    run.kill().unwrap();
    run.wait().unwrap();
}

#[test]
fn a_first_run_that_is_killed_leaves_no_index() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let unfinished = root.join(".codemap/index.db.codemap-new");
    write_files(root, "old");

    kill_halfway(root, &["--full"]);

    assert_eq!(classes(root), "{\"error\":\"There is no index. Run `codemap --full`.\"}\n");
    assert!(unfinished.exists());
    let ignored = fs::read_to_string(root.join(".codemap/.gitignore")).unwrap();
    assert!(ignored.split('\n').any(|line| line == "index.db.codemap-new*"));
    assert!(codemap(root, &["--full"]).status().unwrap().success());
    assert_eq!(classes(root), format!("[{{\"start\":\"old\",\"n\":{FILES}}}]\n"));
    assert!(!unfinished.exists());
}

#[test]
fn of_two_runs_at_once_one_writes_the_index() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    write_files(root, "old");

    let runs = [(); 4].map(|()| codemap(root, &["--full"]).spawn().unwrap());
    let outputs = runs.map(|run| run.wait_with_output().unwrap());

    let (good, refused): (Vec<_>, Vec<_>) =
        outputs.iter().partition(|output| output.status.success());
    assert_ne!(good.len(), 0);
    for output in refused {
        let said = text(output);
        assert!(said.starts_with("Index already running (lock held by pid "), "{said}");
    }
    assert_eq!(classes(root), format!("[{{\"start\":\"old\",\"n\":{FILES}}}]\n"));
}

/// SQLite lets one write while others read, and each sees one state.
#[test]
fn questions_are_answered_while_a_run_writes() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let write = |class: usize| {
        let text = format!(".c{class} {{}}\n");
        fs::write(root.join("a.css"), &text).unwrap();
        fs::write(root.join("b.css"), &text).unwrap();
    };
    write(0);
    assert!(codemap(root, &["--full"]).status().unwrap().success());
    let sql = "SELECT count(DISTINCT name) AS names, count(*) AS n FROM css_classes";
    let is_done = AtomicBool::new(false);
    let ask = || {
        while !is_done.load(Ordering::Relaxed) {
            let query = ["query", "--no-auto-index", "--json", sql];
            let answer = codemap(root, &query).output().unwrap();
            assert_eq!(text(&answer), "[{\"names\":1,\"n\":2}]\n");
        }
    };
    thread::scope(|scope| {
        for _ in 0..3 {
            scope.spawn(ask);
        }
        for class in 1..=8 {
            write(class);
            let run = codemap(root, &["--files", "a.css", "b.css"]).output().unwrap();
            // First, so that the others end when this fails.
            is_done.store(!run.status.success() || class == 8, Ordering::Relaxed);
            assert!(run.status.success(), "{}", text(&run));
        }
    });
}

/// It knows nothing of the lock of codemap, as a tool that looks into the index.
#[test]
fn a_run_waits_while_another_program_writes_for_a_moment() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("a.css"), ".old {}\n").unwrap();
    assert!(codemap(root, &["--full"]).status().unwrap().success());
    fs::write(root.join("a.css"), ".new {}\n").unwrap();

    let other = codemap_db::open(&root.join(".codemap/index.db")).unwrap();
    other.execute_batch("BEGIN IMMEDIATE").unwrap();
    let run = codemap(root, &["--files", "a.css"]).spawn().unwrap();
    while !root.join(".codemap/index.lock").exists() {
        thread::sleep(Duration::from_millis(1));
    }
    thread::sleep(Duration::from_millis(150));
    other.execute_batch("ROLLBACK").unwrap();
    let run = run.wait_with_output().unwrap();
    assert!(run.status.success(), "{}", text(&run));
    assert!(classes(root).contains("new"));
}

#[test]
fn a_query_says_when_there_is_no_usable_index() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let ask = || text(&codemap(root, &["query", "--no-auto-index", "SELECT 1"]).output().unwrap());
    assert_eq!(ask(), "There is no index. Run `codemap --full`.\n");

    fs::write(root.join(".codemap/index.db"), "not a database, but long enough".repeat(100))
        .unwrap();
    assert!(ask().contains("file is not a database"), "{}", ask());
}

#[test]
fn a_query_without_an_index_makes_one() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("a.css"), ".a {}").unwrap();
    let ask = || codemap(root, &["query", "--json", "SELECT path FROM files"]).output().unwrap();

    let (first, second) = (ask(), ask());

    let notes = String::from_utf8(first.stderr).unwrap();
    assert!(notes.starts_with("Auto-indexed (full) 1 file(s) in "), "{notes}");
    assert_eq!(first.stdout, b"[{\"path\":\"a.css\"}]\n");
    assert_eq!(second.stdout, first.stdout);
}

#[test]
fn a_batch_without_input_says_so() {
    let folder = tempfile::tempdir().unwrap();
    let run = codemap(folder.path(), &["query", "batch", "--stdin"]).output().unwrap();
    assert_eq!(text(&run), "{\"error\":\"codemap query batch: stdin was empty.\"}\n");
    assert_eq!(run.status.code(), Some(1));
}

#[test]
fn performance_divides_the_whole_run_into_phases() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    write_files(root, "a");
    // In the project it would be a new file for the next run.
    let elsewhere = tempfile::tempdir().unwrap();
    let file = elsewhere.path().join("performance.json");

    let run = codemap(root, &["--full", "--performance"])
        .env("CODEMAP_PERFORMANCE_JSON", &file)
        .output()
        .unwrap();

    let content = fs::read_to_string(&file).unwrap();
    let report: serde_json::Value = serde_json::from_str(&content).unwrap();
    let phases = report.as_object().unwrap().iter().filter_map(|(name, time)| {
        let is_sum = matches!(name.as_str(), "run_ms" | "total_ms");
        (name.ends_with("_ms") && !is_sum).then(|| time.as_u64().unwrap())
    });
    assert_eq!(phases.sum::<u64>(), report["run_ms"].as_u64().unwrap());
    assert!(report["peak_memory_bytes"]["insert"].as_u64().unwrap() > 1024 * 1024);
    assert_eq!(report["slowest_files"].as_array().unwrap().len(), 10);
    assert!(text(&run).contains("  Performance breakdown (ms) and peak memory\n    collect: "));

    codemap(root, &["--performance"]).env("CODEMAP_PERFORMANCE_JSON", &file).output().unwrap();
    let report: serde_json::Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    for phase in ["parse_ms", "bindings_ms", "heritage_ms", "calls_ms", "total_ms"] {
        assert_eq!(report[phase], 0, "nothing has changed: {phase}");
    }
    assert_ne!(report["look_ms"], 0);
}

/// `--files` begins one that holds only these.
#[test]
fn a_first_part_that_is_killed_leaves_no_index() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    write_files(root, "old");
    let names: Vec<String> = (0..FILES).map(|index| format!("{index}.css")).collect();
    let args: Vec<&str> =
        std::iter::once("--files").chain(names.iter().map(String::as_str)).collect();

    kill_halfway(root, &args);

    assert_eq!(classes(root), "{\"error\":\"There is no index. Run `codemap --full`.\"}\n");
    assert!(!root.join(".codemap/index.db").exists());
}

fn git(root: &Path, args: &[&str]) {
    let author = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
    let done = Command::new("git").current_dir(root).args(author).args(args).output().unwrap();
    assert!(done.status.success(), "{}", text(&done));
}

#[test]
fn a_whole_run_and_the_summary_name_repositories_that_are_left_out() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    for repository in ["", "tools/one"] {
        let place = root.join(repository);
        fs::create_dir_all(&place).unwrap();
        fs::write(place.join("a.ts"), "export const a = 1;\n").unwrap();
        git(&place, &["init", "-q"]);
    }
    let note = "tools/one is a repository of its own";
    let says = |args: &[&str]| {
        let output = codemap(root, args).output().unwrap();
        assert!(output.status.success(), "{}", text(&output));
        text(&output).matches(note).count()
    };
    assert_eq!(says(&["show", "a"]), 0);
    assert_eq!(says(&["--full"]), 1);
    assert_eq!(says(&["query", "--json", "-r", "index-summary"]), 1);
    assert_eq!(says(&["query", "--json", "-r", "fan-in"]), 0);
    assert_eq!(says(&[]), 0);
}

/// The other worktree has names that nobody has committed.
#[test]
fn a_first_run_in_a_worktree_that_is_killed_leaves_no_index() {
    let folder = tempfile::tempdir().unwrap();
    let [main, worktree] = ["main", "worktree"].map(|name| folder.path().join(name));
    fs::create_dir(&main).unwrap();
    write_files(&main, "old");
    git(&main, &["init", "-q"]);
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-qm", "a"]);
    fs::write(main.join("0.css"), ".secret {}\n").unwrap();
    assert!(codemap(&main, &["--full"]).status().unwrap().success());
    git(&main, &["worktree", "add", "-q", worktree.to_str().unwrap()]);
    for index in 0..FILES / 4 {
        fs::write(worktree.join(format!("{index}.css")), format!(".new{index} {{}}\n")).unwrap();
    }

    kill_halfway(&worktree, &[]);

    assert_eq!(classes(&worktree), "{\"error\":\"There is no index. Run `codemap --full`.\"}\n");
    let run = codemap(&worktree, &[]).output().unwrap();
    assert!(text(&run).contains("Started from a copy of "), "{}", text(&run));
    let sql = "SELECT count(*) AS n FROM css_classes WHERE name = 'secret'";
    let secret = codemap(&worktree, &["query", "--json", sql]).output().unwrap();
    assert_eq!(text(&secret), "[{\"n\":0}]\n");
}
