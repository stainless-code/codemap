//! Whoever tries this version can go back to 0.18.1 and use both by turns in one
//! project. Each makes its own index in the same file.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use codemap_db::rusqlite::Connection;

const OF_0_18_1: &str = include_str!("0.18.1.sql");
const FILES: &str = "SELECT path FROM files";

fn run(root: &Path, args: &[&str]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
    command.current_dir(root).env_remove("CODEMAP_ROOT").env_remove("CODEMAP_STATE_DIR");
    command.args(args).output().unwrap()
}

fn codemap(root: &Path, args: &[&str]) -> String {
    let output = run(root, args);
    assert!(output.status.success(), "{args:?}: {output:?}");
    String::from_utf8(output.stdout).unwrap()
}

#[test]
fn an_older_version_can_take_over_and_give_back() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("a.ts"), "export function a() {}\na();\n").unwrap();
    codemap(root, &["query", "--save-baseline=mine", FILES]);

    for _ in 0..2 {
        let calls = codemap(root, &["query", "--json", "SELECT file_path, callee_name FROM calls"]);
        assert_eq!(calls.trim_ascii(), r#"[{"file_path":"a.ts","callee_name":"a"}]"#);
        let kept = codemap(root, &["query", "--json", "--baseline=mine", FILES]);
        assert!(kept.contains(r#""added":[]"#), "{kept}");

        // It runs on a connection that knows nothing of this version.
        let db = Connection::open(root.join(".codemap/index.db")).unwrap();
        db.execute_batch(OF_0_18_1).unwrap();
        db.execute_batch(
            "PRAGMA foreign_keys = ON;
             INSERT INTO files (path, content_hash, size, line_count, language, last_modified,
               indexed_at) VALUES ('a.ts', '', 0, 1, 'ts', 0, 0);
             INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start,
               column_start, column_end) VALUES ('a.ts', 'b', 'b', 'c', 1, 0, 1);
             DELETE FROM files;",
        )
        .unwrap();
        let count = |table: &str| -> i64 {
            let sql = format!("SELECT count(*) FROM {table}");
            db.query_row(&sql, [], |row| row.get(0)).unwrap()
        };
        assert_eq!([count("calls"), count("query_baselines")], [0, 1]);
    }
}

#[test]
fn the_tables_behind_the_views_say_what_they_have() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("a.ts"), "export function a() {}\na();\n").unwrap();

    let sql = "SELECT n.path, callee_name FROM main.calls c JOIN file_numbers n ON n.id = c.file";
    let rows = codemap(root, &["query", "--json", sql]);
    assert_eq!(rows.trim_ascii(), r#"[{"path":"a.ts","callee_name":"a"}]"#);

    let wrong = run(root, &["query", "--json", "SELECT file_path FROM main.calls"]);
    let said = String::from_utf8([wrong.stdout, wrong.stderr].concat()).unwrap();
    assert!(!wrong.status.success(), "{said}");
    assert!(said.contains("Leave out `main.` for its path."), "{said}");
}
