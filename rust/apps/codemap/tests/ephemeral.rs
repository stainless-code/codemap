//! `codemap query --ephemeral`, which leaves no trace.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn ask(root: &Path, args: &[&str]) -> (String, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
        .current_dir(root)
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .args(["query", "--json"])
        .args(args)
        .output()
        .unwrap();
    let text = |bytes: Vec<u8>| String::from_utf8(bytes).unwrap();
    let (out, err) = (text(output.stdout), text(output.stderr));
    assert!(output.status.success(), "{args:?}: {out}{err}");
    (out, err)
}

/// All files with what is in them.
fn files_in(folder: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut files = BTreeMap::new();
    let mut open = vec![folder.to_owned()];
    while let Some(folder) = open.pop() {
        for entry in fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                open.push(path);
            } else {
                files.insert(path.clone(), fs::read(path).unwrap());
            }
        }
    }
    files
}

#[test]
fn writes_nothing_and_sees_the_files_as_they_are() {
    const SQL: &str = "SELECT name, file_path FROM symbols ORDER BY 1";
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("a.ts"), "export const one = 1;\n").unwrap();
    // A normal run would note the error in the state folder.
    fs::write(root.join("broken.ts"), "export const = ;\n").unwrap();
    let before = files_in(root);

    let (rows, notes) = ask(root, &["--ephemeral", SQL]);
    assert_eq!(rows, "[{\"name\":\"one\",\"file_path\":\"a.ts\"}]\n");
    assert!(notes.contains("Ephemeral: indexed 2 file(s) in "), "{notes}");
    assert_eq!(files_in(root), before);

    // An index that is there is neither read nor updated.
    let (indexed, _) = ask(root, &[SQL]);
    assert_eq!(indexed, rows);
    fs::write(root.join("a.ts"), "export const two = 2;\n").unwrap();
    let before = files_in(root);
    let (rows, _) =
        ask(root, &["--ephemeral", "--recipe", "find-export-sites", "--params", "name=two"]);
    assert!(rows.contains("\"file_path\":\"a.ts\""), "{rows}");
    assert_eq!(files_in(root), before);
}

#[test]
fn has_no_base_because_that_would_be_written() {
    let folder = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
        .current_dir(folder.path())
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .args(["query", "--ephemeral", "--base", "HEAD", "--recipe", "fan-in"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let reason = String::from_utf8(output.stderr).unwrap();
    assert!(reason.contains("ephemeral mode writes no base index"), "{reason}");
    assert_eq!(files_in(folder.path()), BTreeMap::new());
}
