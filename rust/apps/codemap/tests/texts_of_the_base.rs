//! Gates that compare rows with an old commit. The folder of that commit lacks
//! the files that are the same now, and some rows need their text.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::Stdio;

use project::{Step, codemap};
use serde_json::{Value, json};
use tempfile::TempDir;

const LIB: &str =
    "export const used = 1;\nexport const oldUnused = 2;\nexport const newUnused = 3;\n";

fn step(root: &Path, step: Value) {
    serde_json::from_value::<Step>(step).unwrap().apply(root);
}

/// `src/new.ts` comes with the change, and `src/base.ts` was there before.
fn changed_project(recipe: &str, params: &Value) -> (TempDir, std::path::PathBuf) {
    let (folder, root) = project::make(true);
    let gate = json!({
        "name": "imports", "recipe": recipe, "params": params,
        "scope": "introduced", "max": 0, "level": "error"
    });
    let old = "import { used, oldUnused } from \"./lib\";\nexport const base = used;\n";
    let new = "import { used, newUnused } from \"./lib\";\nexport const added = used;\n";
    let config = json!({ "gates": [gate] }).to_string();
    let files = json!({
        ".codemap/config.json": config, ".gitignore": ".codemap/*\n!.codemap/config.json\n",
        "src/lib.ts": LIB, "src/base.ts": old, "src/same.ts": "export const same = 1;\n"
    });
    step(&root, json!({ "write": files, "commitAllAt": "2026-01-01T12:00:00Z" }));
    step(&root, json!({ "write": { "src/new.ts": new }, "commitAllAt": "2026-01-02T12:00:00Z" }));
    (folder, root)
}

fn files_in(answer: &str) -> Vec<String> {
    let answer: Value = serde_json::from_str(answer).unwrap();
    let rows = answer["gates"][0]["rows"].as_array().unwrap_or_else(|| panic!("{answer}"));
    rows.iter().map(|row| row["file_path"].as_str().unwrap().to_owned()).collect()
}

#[test]
fn an_old_row_is_not_new_because_its_file_is_the_same() {
    let to_other = json!({ "old_source": "./lib", "new_source": "./other" });
    for (recipe, params) in [("unused-imports", json!({})), ("migrate-import-source", to_other)] {
        let (_folder, root) = changed_project(recipe, &params);
        assert_eq!(codemap(&root, &["--full"]).code, Some(0));
        // The second time, the base comes from the cache.
        for _ in 0..2 {
            let answer = codemap(&root, &["gate", "--base", "HEAD~1", "--json"]);
            assert_eq!(files_in(&answer.out), ["src/new.ts"], "{recipe}: {}", answer.err);
        }
    }
}

/// `changes` makes the base, and knows nothing of the gate that comes later.
#[test]
fn a_base_that_something_else_made_gives_the_same_rows() {
    let (_folder, root) = changed_project("unused-imports", &json!({}));
    codemap(&root, &["changes", "--base", "HEAD~1"]);
    let answer = codemap(&root, &["gate", "--base", "HEAD~1", "--json"]);
    assert_eq!(files_in(&answer.out), ["src/new.ts"], "{}", answer.err);
}

#[test]
fn a_server_gives_the_same_rows() {
    let (_folder, root) = changed_project("unused-imports", &json!({}));
    let mut server = project::command_for(&root, &["mcp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = server.stdin.take().unwrap();
    let mut output = BufReader::new(server.stdout.take().unwrap());
    for id in 1..3 {
        let params = json!({ "name": "gate", "arguments": { "base": "HEAD~1" } });
        let call = json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": params });
        writeln!(input, "{call}").unwrap();
        let mut line = String::new();
        output.read_line(&mut line).unwrap();
        let answer: Value = serde_json::from_str(&line).unwrap();
        let text = answer["result"]["content"][0]["text"].as_str().unwrap();
        assert_eq!(files_in(text), ["src/new.ts"]);
    }
    drop(input);
    server.wait().unwrap();
}

/// Without its text, nobody knows whether a row is new.
#[test]
fn a_file_that_cannot_be_read_ends_the_gate() {
    let (_folder, root) = changed_project("unused-imports", &json!({}));
    codemap(&root, &["changes", "--base", "HEAD~1"]);
    let bases: Vec<_> = fs::read_dir(root.join(".codemap/audit-cache")).unwrap().collect();
    let [Ok(base)] = &bases[..] else { panic!("{bases:?}") };
    let file = base.path().join("files/src/base.ts");
    drop(fs::remove_file(&file));
    fs::create_dir_all(file.join("folder")).unwrap();
    let answer = codemap(&root, &["gate", "--base", "HEAD~1", "--json"]);
    assert_eq!(answer.code, Some(1), "{}", answer.out);
    assert!(
        answer.out.contains("the text of `src/base.ts` at that commit can't be read"),
        "{}",
        answer.out
    );
}
