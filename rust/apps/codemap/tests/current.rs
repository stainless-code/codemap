//! An answer comes from an index that is up to date, whatever has happened to
//! the files since the last one.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use tempfile::TempDir;

struct Project {
    _folder: TempDir,
    root: PathBuf,
}

struct Answer {
    out: String,
    notes: String,
}

fn run(program: &str, root: &Path, args: &[&str]) -> Answer {
    let mut command = Command::new(program);
    for (name, _) in std::env::vars_os() {
        let name = name.to_string_lossy().into_owned();
        if name.starts_with("GIT_") || name.starts_with("CODEMAP_") {
            command.env_remove(name);
        }
    }
    let output = command.current_dir(root).args(args).output().unwrap();
    Answer {
        out: String::from_utf8(output.stdout).unwrap(),
        notes: String::from_utf8(output.stderr).unwrap(),
    }
}

impl Project {
    /// With a commit and an index.
    fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let project = Self { root: dunce::canonicalize(folder.path()).unwrap(), _folder: folder };
        project.git(&["init", "-q"]);
        project.write("a.css", ".a {}");
        project.write("lib/b.css", ".b {}");
        project.commit();
        project.codemap(&["--full"]);
        project
    }

    fn write(&self, path: &str, text: &str) {
        let path = self.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn delete(&self, path: &str) {
        fs::remove_file(self.root.join(path)).unwrap();
    }

    fn git(&self, args: &[&str]) {
        let me = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
        run("git", &self.root, &[&me, args].concat());
    }

    fn commit(&self) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-q", "-m", "change"]);
    }

    fn codemap(&self, args: &[&str]) -> Answer {
        run(env!("CARGO_BIN_EXE_codemap"), &self.root, args)
    }

    /// The classes with their files, and whether the index was behind.
    fn classes(&self) -> (String, bool) {
        let sql =
            "SELECT group_concat(file_path || ' ' || name, ', ' ORDER BY file_path, name) AS c
                   FROM css_classes";
        let Answer { out, notes } = self.codemap(&["query", "--json", sql]);
        let rows: serde_json::Value = serde_json::from_str(&out).unwrap();
        let classes = rows[0]["c"].as_str().unwrap_or_default().to_owned();
        (classes, notes.contains("Auto-indexed ("))
    }

    #[track_caller]
    fn assert_classes(&self, expected: &str) {
        assert_eq!(self.classes(), (expected.to_owned(), true));
        assert_eq!(self.classes(), (expected.to_owned(), false), "the second time");
    }
}

#[test]
fn a_file_is_edited_added_moved_and_deleted() {
    let project = Project::new();
    assert_eq!(project.classes(), ("a.css a, lib/b.css b".to_owned(), false));

    project.write("a.css", ".changed {}");
    project.assert_classes("a.css changed, lib/b.css b");
    project.write("lib/c.css", ".c {}");
    project.assert_classes("a.css changed, lib/b.css b, lib/c.css c");
    fs::rename(project.root.join("lib"), project.root.join("moved")).unwrap();
    project.assert_classes("a.css changed, moved/b.css b, moved/c.css c");
    project.delete("a.css");
    project.assert_classes("moved/b.css b, moved/c.css c");
}

#[test]
fn git_switches_ignores_and_commits() {
    let project = Project::new();
    project.git(&["switch", "-q", "-c", "other"]);
    project.write("a.css", ".other {}");
    project.write("new.css", ".new {}");
    project.commit();
    project.assert_classes("a.css other, lib/b.css b, new.css new");
    project.git(&["switch", "-q", "-"]);
    project.assert_classes("a.css a, lib/b.css b");

    project.write("ignored.css", ".ignored {}");
    project.write(".gitignore", "ignored.css\n");
    assert_eq!(project.classes(), ("a.css a, lib/b.css b".to_owned(), false));
    project.delete(".gitignore");
    project.assert_classes("a.css a, ignored.css ignored, lib/b.css b");
}

/// Nobody has edited the file, so only the rules of Git say that it is gone.
#[test]
fn an_indexed_file_is_ignored() {
    let project = Project::new();
    project.write("src/client.ts", "import { on } from './events';\non();\n");
    project.write("src/events/index.ts", "export function on() {}\n");
    project.codemap(&["--full"]);
    let count = || {
        let sql = "SELECT (SELECT count(*) FROM files WHERE path LIKE 'src/events/%') AS files,
                          (SELECT count(*) FROM dependencies) AS dependencies";
        project.codemap(&["query", "--json", "--no-auto-index", sql]).out
    };
    assert_eq!(count().trim_ascii(), r#"[{"files":1,"dependencies":1}]"#);
    project.write(".gitignore", "/src/events/\n");
    project.codemap(&[]);
    assert_eq!(count().trim_ascii(), r#"[{"files":0,"dependencies":0}]"#);
}

#[test]
fn a_file_that_git_does_not_look_at_is_edited() {
    let project = Project::new();
    project.git(&["update-index", "--assume-unchanged", "a.css"]);
    project.write("a.css", ".hidden {}");
    project.assert_classes("a.css hidden, lib/b.css b");
}

#[test]
fn a_file_is_written_again_as_it_was() {
    let project = Project::new();
    project.write("a.css", ".a {}");
    assert_eq!(project.classes(), ("a.css a, lib/b.css b".to_owned(), false));
}

#[test]
fn there_is_no_repository() {
    let project = Project::new();
    fs::remove_dir_all(project.root.join(".git")).unwrap();
    project.codemap(&["--full"]);
    project.write("a.css", ".changed {}");
    project.write("lib/c.css", ".c {}");
    project.delete("lib/b.css");
    project.assert_classes("a.css changed, lib/c.css c");
}

#[test]
fn the_config_changes() {
    let project = Project::new();
    project.write(".codemap/config.json", r#"{"include":["lib/**"]}"#);
    project.assert_classes("lib/b.css b");
}

#[test]
fn there_is_no_index_or_an_old_one() {
    let project = Project::new();
    let index = project.root.join(".codemap/index.db");
    fs::remove_file(&index).unwrap();
    project.assert_classes("a.css a, lib/b.css b");

    let db = codemap_db::open(&index).unwrap();
    codemap_db::set_meta(&db, "schema_version", "12").unwrap();
    drop(db);
    project.assert_classes("a.css a, lib/b.css b");
}

#[test]
fn the_project_is_moved() {
    let project = Project::new();
    let moved = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(moved.path()).unwrap().join("moved");
    fs::rename(&project.root, &root).unwrap();
    let project = Project { _folder: moved, root };
    project.assert_classes("a.css a, lib/b.css b");
}

#[test]
fn nobody_wants_an_update() {
    let project = Project::new();
    project.write("a.css", ".changed {}");
    let sql = "SELECT name FROM css_classes WHERE file_path = 'a.css'";
    let old = "[{\"name\":\"a\"}]\n";

    let Answer { out, notes } = project.codemap(&["query", "--json", "--no-auto-index", sql]);
    assert_eq!((&*out, &*notes), (old, ""));
    project.commit();
    let Answer { out, notes } = project.codemap(&["query", "--json", "--no-auto-index", sql]);
    assert_eq!(out, old);
    assert!(notes.starts_with("Index was built at "), "{notes}");
    assert!(notes.ends_with("; run `codemap` to catch up.\n"), "{notes}");

    fs::remove_file(project.root.join(".codemap/index.db")).unwrap();
    let Answer { out, .. } = project.codemap(&["query", "--json", "--no-auto-index", sql]);
    assert_eq!(out, "{\"error\":\"There is no index. Run `codemap --full`.\"}\n");
}

/// A run that is just writing has the lock.
#[test]
fn an_answer_from_a_current_index_waits_for_nobody() {
    let project = Project::new();
    let lock =
        serde_json::json!({ "pid": std::process::id(), "started_at": "2999-01-01T00:00:00.000Z" });
    project.write(".codemap/index.lock", &lock.to_string());
    assert_eq!(project.classes(), ("a.css a, lib/b.css b".to_owned(), false));
}

/// What a run prints, without times and sizes.
fn said(answer: &Answer) -> String {
    let lines = answer.out.split('\n').take_while(|line| !line.contains("Codemap ("));
    lines.map(str::trim_ascii).filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n")
}

#[test]
fn a_run_says_what_it_does() {
    let project = Project::new();
    assert_eq!(
        said(&project.codemap(&[])),
        "Incremental: 0 changed, 0 deleted\nIndex is up to date"
    );
    project.write("a.css", ".changed {}");
    project.delete("lib/b.css");
    assert_eq!(
        said(&project.codemap(&[])),
        "Incremental: 1 changed, 1 deleted\nRemoved 1 deleted files from index"
    );
    assert_eq!(project.classes(), ("a.css changed".to_owned(), false));

    project.write(".codemap/config.json", r#"{"include":["lib/**"]}"#);
    assert_eq!(said(&project.codemap(&[])), "Full rebuild requested...");
}

#[test]
fn only_the_named_files_are_read() {
    let project = Project::new();
    project.write("a.css", ".changed {}");
    project.write("lib/b.css", ".other {}");
    let answer = project.codemap(&["--files", "a.css"]);
    assert_eq!(said(&answer), "Targeted reindex: 1 files");
    let sql = "SELECT group_concat(name ORDER BY name) AS names FROM css_classes";
    let query = ["query", "--json", "--no-auto-index", sql];
    assert_eq!(project.codemap(&query).out, "[{\"names\":\"b,changed\"}]\n");
    project.assert_classes("a.css changed, lib/b.css other");
}

/// Then it holds only these, and says so until a whole run.
#[test]
fn named_files_without_an_index_give_a_part_of_one() {
    let project = Project::new();
    fs::remove_file(project.root.join(".codemap/index.db")).unwrap();
    project.codemap(&["--files", "a.css"]);
    let query = ["query", "--json", "--no-auto-index", "SELECT name FROM css_classes"];
    let refused = project.codemap(&query).out;
    assert!(refused.contains("The index is partial — 1 of 2 files —"), "{refused}");
    project.assert_classes("a.css a, lib/b.css b");
}

/// Nobody updates it, so an answer may only rest on files that it has as they are.
#[test]
fn a_part_with_an_old_file_gives_no_answer() {
    let project = Project::new();
    fs::remove_file(project.root.join(".codemap/index.db")).unwrap();
    project.write("one.ts", "export function one() {}\n");
    assert!(project.codemap(&["show", "one"]).notes.contains("1 of 3 files"));
    project.write(".codemap/config.json", r#"{ "autoIndex": false }"#);
    assert_eq!(project.codemap(&["show", "one"]).out, "one.ts:1-1\n  one()\n");

    project.write("one.ts", "\nexport function one() {}\n");

    let Answer { out, notes } = project.codemap(&["show", "one"]);
    assert_eq!(out, "");
    assert!(notes.contains("does not cover this run's files (one.ts)"), "{notes}");
}

#[test]
fn a_named_file_has_to_be_one() {
    let project = Project::new();
    for (path, reason) in [
        ("lib", "\"lib\" is a folder, not a file. Name the files to index."),
        ("../x.css", "\"../x.css\" is not a file inside the project "),
        #[cfg(unix)]
        ("a.css/", "\"a.css/\" can't be read (not a directory). Name the files to index."),
        ("gone.css", "nothing was indexed."),
    ] {
        let Answer { out, notes } = project.codemap(&["--files", path]);
        assert_eq!(out, "");
        assert!(notes.contains(reason), "{path}: {notes}");
    }
}

#[test]
fn a_command_that_refuses_leaves_no_state_folder() {
    let project = Project::new();
    project.write("broken.json", "{");
    let elsewhere = tempfile::tempdir().unwrap();
    let outside = elsewhere.path().join("state");
    let outside = outside.to_str().unwrap();
    let query = ["query", "--recipe", "large-functions"];
    for (state, command, reason) in [
        (outside, &["gate", "--base", "HEAD"][..], "must be inside the repository"),
        (outside, &[&query[..], &["--base", "HEAD"]].concat(), "must be inside the repository"),
        ("new", &["gate", "--base", "nope"], "cannot resolve \"nope\""),
        ("new", &["--config", "broken.json", "gate"], "broken.json"),
        ("new", &["changes", "--base", "nope"], "cannot resolve \"nope\""),
        ("new", &[&query[..], &["--base", "nope"]].concat(), "cannot resolve \"nope\""),
    ] {
        let answer = project.codemap(&[&["--state-dir", state], command].concat());
        assert!(answer.notes.contains(reason), "{command:?}: {}", answer.notes);
        assert!(!project.root.join(state).exists(), "{command:?} left {state}");
    }
}

/// They hold old texts of files, which may have a password in them.
#[test]
fn the_first_run_removes_the_commits_of_another_version() {
    let commands = [
        &[][..],
        &["--full"],
        &["query", "--json", "SELECT 1"],
        &["gate"],
        &["mcp"],
        &["impact", "a"],
    ];
    for (args, has_index) in commands.into_iter().flat_map(|args| [(args, true), (args, false)]) {
        let project = Project::new();
        if !has_index {
            fs::remove_file(project.root.join(".codemap/index.db")).unwrap();
        }
        let old = ".codemap/audit-cache/v53.4-0123456789012345678901234567890123456789";
        project.write(&format!("{old}/secret.ts"), "export const password = 1;");
        project.codemap(args);
        assert!(!project.root.join(old).exists(), "{args:?}, with an index: {has_index}");
    }
}

/// What a run saw of the files before it had to wait may be old.
#[test]
fn an_edit_while_a_question_waits_is_in_its_answer() {
    let project = Project::new();
    let lock = project.root.join(".codemap/index.lock");
    let held = r#"{"pid":PID,"started_at":"2999-01-01T00:00:00.000Z"}"#;
    fs::write(&lock, held.replace("PID", &std::process::id().to_string())).unwrap();
    project.write("a.css", ".changed {}");
    std::thread::scope(|scope| {
        let waiting = scope.spawn(|| project.classes().0);
        std::thread::sleep(std::time::Duration::from_millis(1500));
        assert!(!waiting.is_finished(), "it doesn't wait");
        project.write("lib/b.css", ".late {}");
        fs::remove_file(&lock).unwrap();
        assert_eq!(waiting.join().unwrap(), "a.css changed, lib/b.css late");
    });
}

/// Without a repository nothing else takes the place of its rows.
#[test]
fn rows_of_a_churn_file_go_with_it() {
    let folder = tempfile::tempdir().unwrap();
    let project = Project { root: dunce::canonicalize(folder.path()).unwrap(), _folder: folder };
    let config = ".codemap/config.json";
    let rows = r#"[{ "file_path": "a.css", "commit_count": 4, "weighted_commits": 2.5 }]"#;
    let others = rows.replace("a.css", "b.css");
    project.write("a.css", ".a {}");
    let churn = || {
        let sql = "SELECT file_path, commit_count FROM file_churn";
        project.codemap(&["query", "--json", sql]).out
    };
    let all = "[{\"file_path\":\"a.css\",\"commit_count\":4}]\n";
    for (what, change, expected) in [
        ("it is broken", &(|| project.write("churn.json", "nothing")) as &dyn Fn(), "[]\n"),
        ("it is gone", &|| project.delete("churn.json"), "[]\n"),
        ("the setting is gone", &|| project.write(config, "{}"), "[]\n"),
        // It is fine, so the rows from before still count.
        ("it is about others", &|| project.write("churn.json", &others), all),
    ] {
        project.write(config, r#"{ "churn": { "file": "churn.json" } }"#);
        project.write("churn.json", rows);
        assert_eq!(churn(), all);
        change();
        assert_eq!(churn(), expected, "{what}");
        assert_eq!(churn(), expected, "{what}, the second time");
    }
}

/// Not on Windows, where Rust doesn't tell when something else than the text of a
/// file has changed.
#[cfg(unix)]
#[test]
fn settings_change_but_not_their_size_or_time() {
    const TARGETS: &str = "SELECT resolved_path FROM imports";
    let project = Project::new();
    let time = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_hours(400_000);
    let leads_to = |name: &str| {
        project.write("package.json", &format!(r##"{{"imports":{{"#target":"./{name}.ts"}}}}"##));
        let file = fs::File::options().write(true).open(project.root.join("package.json")).unwrap();
        file.set_modified(time).unwrap();
        project.codemap(&["query", "--json", TARGETS]).out
    };
    project.write("x.ts", "export const target = 1;\n");
    project.write("y.ts", "export const target = 2;\n");
    project.write("source.ts", "import { target } from '#target';\ntarget;\n");
    assert_eq!(leads_to("x"), "[{\"resolved_path\":\"x.ts\"}]\n");
    assert_eq!(leads_to("y"), "[{\"resolved_path\":\"y.ts\"}]\n");
}

#[test]
fn the_state_folder_is_that_of_the_option_and_then_of_the_variable() {
    let project = Project::new();
    let index_with = |args: &[&str]| {
        let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
        command.current_dir(&project.root).env("CODEMAP_STATE_DIR", ".variable");
        assert!(command.args(args).arg("--full").output().unwrap().status.success());
    };
    let exists = |folder: &str| project.root.join(folder).join("index.db").exists();
    index_with(&["--state-dir", ".option"]);
    assert!(exists(".option") && !exists(".variable"));
    index_with(&[]);
    assert!(exists(".variable"));
}

/// Git tracks a build, but not the config beside it, which counts all the same.
#[test]
fn a_config_in_a_folder_that_is_left_out_appears_and_changes() {
    let project = Project::new();
    project.write("src/a.ts", "export const a = 1;");
    project.write("src/b.ts", "export const a = 1;");
    project.write(
        "lib/dist/deep/index.d.ts",
        "export { a } from \"~/x\";\nexport { a as b } from \"#x\";",
    );
    project.git(&["add", "-f", "lib/dist"]);
    project.commit();
    let targets = || {
        let sql = "SELECT group_concat(re_export_resolved_path, ' ' ORDER BY line_start) AS t
                   FROM exports WHERE file_path LIKE 'lib/dist/%'";
        project.codemap(&["query", "--json", sql]).out
    };
    let is = |found: &str| format!("[{{\"t\":{found}}}]\n");
    let tsconfig =
        |to: &str| format!(r#"{{ "compilerOptions": {{ "paths": {{ "~/x": ["{to}"] }} }} }}"#);
    assert_eq!(targets(), is("null"));

    project.write("lib/dist/tsconfig.json", &tsconfig("../../src/a.ts"));
    assert_eq!(targets(), is("\"src/a.ts\""));
    project.write("lib/dist/tsconfig.json", &tsconfig("../../src/b.ts"));
    assert_eq!(targets(), is("\"src/b.ts\""));
    let nothing_changed = project.codemap(&["query", "SELECT 1"]).notes;
    assert!(!nothing_changed.contains("Auto-indexed"), "{nothing_changed}");
    project.delete("lib/dist/tsconfig.json");
    assert_eq!(targets(), is("null"));

    project.write("lib/dist/package.json", r##"{ "imports": { "#x": "./deep/index.d.ts" } }"##);
    assert_eq!(targets(), is("\"lib/dist/deep/index.d.ts\""));
}

/// Without a build, a package leads to its source, but only if one file can be
/// meant.
#[test]
fn a_second_source_of_a_package_comes_and_goes() {
    let project = Project::new();
    project.write("package.json", r#"{ "name": "root", "workspaces": ["p"] }"#);
    project.write("p/package.json", r#"{ "name": "@w/new", "exports": "./dist/a/b.js" }"#);
    project.write("p/src/a/b.ts", "export const made = 1;");
    project.write("app/a.ts", "import { made } from \"@w/new\";");
    project.write(".gitignore", "*.mts\n");
    let target = || {
        let sql = "SELECT resolved_path AS t FROM imports WHERE file_path = 'app/a.ts'";
        project.codemap(&["query", "--json", sql]).out
    };
    let only = "[{\"t\":\"p/src/a/b.ts\"}]\n";
    assert_eq!(target(), only);
    // The second one isn't in the index.
    for twin in ["p/src/a/b.tsx", "p/src/a/b.mts"] {
        project.write(twin, "export const made = 1;");
        assert_eq!(target(), "[{\"t\":null}]\n", "{twin}");
        project.delete(twin);
        assert_eq!(target(), only, "without {twin}");
    }
}

/// With a `baseUrl`, the resolver took this for the package and a place in it.
#[test]
fn a_private_import_that_the_package_does_not_name_leads_nowhere() {
    let project = Project::new();
    project.write("package.json", r##"{ "main": "b.js", "imports": { "#b": "./b.js" } }"##);
    project.write("tsconfig.json", r#"{ "compilerOptions": { "baseUrl": "." } }"#);
    project.write("b.js", "export {};");
    project.write("a.ts", "import \"#b\";\nimport \"#inner/index\";");
    let sql = "SELECT source, resolved_path AS t FROM imports ORDER BY source";
    let expected =
        "[{\"source\":\"#b\",\"t\":\"b.js\"},{\"source\":\"#inner/index\",\"t\":null}]\n";
    assert_eq!(project.codemap(&["query", "--json", sql]).out, expected);
}

/// If `import_folders` lacks one of a new index, the next change there goes
/// unnoticed. One more only costs a look.
#[test]
fn no_folder_of_an_import_is_forgotten() {
    let project = Project::new();
    let folders = || -> Vec<String> {
        let sql = "SELECT json_extract(value, '$[0]') AS folder
                   FROM json_each((SELECT value FROM meta WHERE key = 'import_folders'))";
        let answer = project.codemap(&["query", "--json", sql]).out;
        let rows: Vec<serde_json::Value> = serde_json::from_str(&answer).unwrap();
        rows.iter().map(|row| row["folder"].as_str().unwrap().to_owned()).collect()
    };
    project.write("src/a.ts", "import \"./sub\";\nimport \"./late/x\";\nimport \"./sub/y\";");
    project.write("src/sub/index.ts", "export {};");
    project.write("src/late/x.ts", "export {};");
    project.write(".gitignore", "late/\n");
    project.commit();
    folders();
    for (what, change) in [
        (
            "a folder becomes a script",
            &(|| {
                fs::remove_dir_all(project.root.join("src/sub")).unwrap();
                project.write("src/sub.ts", "export {};");
            }) as &dyn Fn(),
        ),
        ("a script becomes a file without an ending", &|| {
            project.delete("src/sub.ts");
            project.write("src/sub", "");
        }),
        ("nothing is ignored any more", &|| project.delete(".gitignore")),
    ] {
        change();
        let updated = folders();
        project.codemap(&["--full"]);
        let new = folders();
        assert!(new.iter().all(|folder| updated.contains(folder)), "{what}: {updated:?} {new:?}");
    }
}

/// The first run changes the project folder itself, when it makes `.codemap`.
/// Whether that falls into the tick of the clock in which it begins is up to
/// chance, so this tries often.
#[test]
fn after_a_first_run_no_question_has_anything_to_do() {
    for attempt in 0..30 {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let project = Project { root, _folder: folder };
        let first = [&["--full"][..], &[], &["query", "SELECT 1"]][attempt % 3];
        project.write("package.json", r#"{ "workspaces": ["p"] }"#);
        project.write("p/package.json", r#"{ "name": "@w/a", "exports": "./dist/a.js" }"#);
        project.write("p/src/a.ts", "export const a = 1;");
        project.write("tsconfig.json", r#"{ "compilerOptions": { "paths": { "~/*": ["./*"] } } }"#);
        project.write(".gitignore", "dist/\n");
        project.write(
            "src/x.ts",
            "import \"@w/a\";\nimport \"~/no\";\nimport \"../no\";\nfunction x() {}",
        );
        if attempt % 2 == 0 {
            project.git(&["init", "-q"]);
            project.commit();
        }
        project.codemap(first);
        let index = || fs::read(project.root.join(".codemap/index.db")).unwrap();
        let before = index();
        let notes = project.codemap(&["query", "SELECT 1"]).notes;
        assert!(!notes.contains("Auto-indexed"), "{attempt}, {first:?}: {notes}");
        assert!(index() == before, "{attempt}, {first:?}: the question wrote");
    }
}

/// An old index could let something pass that isn't right any more.
#[cfg(unix)]
#[test]
fn a_gate_fails_when_the_index_cannot_follow_the_files() {
    use std::os::unix::fs::PermissionsExt;
    let project = Project::new();
    let gates = r#"{ "gates": [{ "name": "few", "level": "error", "sql": "SELECT path FROM files", "max": 9 }] }"#;
    project.write(".codemap/config.json", gates);
    let passed = project.codemap(&["gate", "--json"]);
    assert!(passed.out.contains(r#""status":"pass""#), "{}", passed.out);

    project.write("new.css", ".new {}");
    let state_dir = project.root.join(".codemap");
    let set_mode =
        |mode| fs::set_permissions(&state_dir, fs::Permissions::from_mode(mode)).unwrap();
    set_mode(0o555);
    // Root may write anywhere.
    let is_root = fs::write(state_dir.join("probe"), "").is_ok();
    let failed = project.codemap(&["gate", "--json"]);
    set_mode(0o755);
    if !is_root {
        assert!(failed.out.contains("can't write to"), "{}", failed.out);
        assert!(!failed.out.contains("status"), "{}", failed.out);
    }
}
