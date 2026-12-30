//! `context` is the first thing that an agent reads, so it says less in a
//! large project.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fmt::Write as _;
use std::fs;
use std::process::Command;

use serde_json::Value;

const HUBS: usize = 6;

/// Files, functions of each, the longest signature, and markers.
fn shown_in_a_project_with(files: usize) -> [usize; 4] {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let mut functions = String::new();
    for name in ["one", "two", "three", "four"] {
        let given = "given: string, ".repeat(20);
        writeln!(functions, "export function {name}({given}): void {{}}\n// TODO: x").unwrap();
    }
    for hub in 0..HUBS {
        fs::write(root.join(format!("hub{hub}.ts")), &functions).unwrap();
    }
    let mut imports = String::new();
    for hub in 0..HUBS {
        writeln!(imports, "import {{ one }} from './hub{hub}';").unwrap();
    }
    for file in HUBS..files {
        let text = if file < HUBS + 3 { &*imports } else { "" };
        fs::write(root.join(format!("{file}.ts")), text).unwrap();
    }

    let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
        .env_remove("CODEMAP_STATE_DIR")
        .arg("--root")
        .arg(root)
        .arg("context")
        .output()
        .unwrap();
    let answer: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(answer["project"]["file_count"], files);
    let hubs = answer["start_here"]["hub_leaders"].as_array().unwrap();
    let signatures = hubs[0]["signatures"].as_array().unwrap();
    let longest =
        signatures.iter().map(|one| one["signature"].as_str().unwrap().chars().count()).max();
    let markers = answer["sample_markers"].as_array().unwrap();
    [hubs.len(), signatures.len(), longest.unwrap(), markers.len()]
}

#[test]
fn a_large_project_gets_a_shorter_context() {
    assert_eq!(shown_in_a_project_with(500), [5, 3, 120, 20]);
    assert_eq!(shown_in_a_project_with(501), [3, 2, 80, 15]);
    assert_eq!(shown_in_a_project_with(5001), [2, 1, 60, 10]);
}
