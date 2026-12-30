//! Files that look too deep and aren't, and one that really can't be read.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;
use std::process::Command;

fn codemap(root: &Path, args: &[&str]) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .args(["--root", root.to_str().unwrap()])
        .args(args)
        .output()
        .unwrap();
    let all = [output.stdout.as_slice(), output.stderr.as_slice()].concat();
    let text = String::from_utf8(all).unwrap();
    assert!(output.status.success(), "{args:?}: {text}");
    text
}

fn query(root: &Path, sql: &str) -> String {
    codemap(root, &["query", "--json", sql]).trim_ascii_end().to_owned()
}

/// There isn't enough stack if every word in it could be a level.
#[test]
fn a_long_file_is_not_a_deep_one() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let text = "// TODO later\n".repeat(200_000) + "export const found = 1;\n";
    fs::write(root.join("todo.ts"), text).unwrap();
    assert!(!codemap(root, &["--full"]).contains("Parse error"));
    assert_eq!(query(root, "SELECT name FROM symbols"), "[{\"name\":\"found\"}]");
}

/// Reading it took more than the ten seconds that a file has, while every link
/// of the chain and every member of the enum looked at all others.
#[test]
fn a_chain_of_calls_and_a_large_enum_are_read_in_time() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("chain.ts"), format!("a{};", ".b()\n".repeat(20_000))).unwrap();
    let members: Vec<String> = (0..100_000).map(|number| format!("B{number}")).collect();
    fs::write(root.join("enum.ts"), format!("export enum A {{ {} }}", members.join(", "))).unwrap();
    let run = codemap(root, &["--full"]);
    assert!(!run.contains("Parse error"), "{run}");
    assert_eq!(query(root, "SELECT count(*) AS n FROM calls"), "[{\"n\":20000}]");
}

#[test]
fn a_file_that_cannot_be_read_stops_nobody() {
    const ERRORS: &str = "SELECT file_path, message FROM parse_errors ORDER BY 1";
    const TOLD: &str = "[{\"file_path\":\"deep.css\",\"message\":\"parser threw: the CSS parser crashed on this file\"},{\"file_path\":\"deep.ts\",\"message\":\"nested too deeply to parse\"}]";
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let deep = ["deep.css", "deep.ts"];
    let write = || {
        fs::write(root.join("deep.css"), "@media x{\n".repeat(20_000)).unwrap();
        // The space in it isn't the usual one.
        fs::write(root.join("deep.ts"), "typeof\u{a0}".repeat(1_500_000) + "a").unwrap();
    };
    write();
    fs::write(root.join("a.css"), ".good {}").unwrap();
    fs::write(root.join("z.ts"), "export const good = 1;\ngood;\n").unwrap();

    codemap(root, &["--full"]);
    assert_eq!(query(root, ERRORS), TOLD);
    let log = fs::read_to_string(root.join(".codemap/errors.log")).unwrap();
    assert!(log.contains("Z\tdeep.ts\tsyntax error: nested too deeply to parse\n"), "{log}");
    let good = "SELECT (SELECT count(*) FROM css_classes) + (SELECT count(*) FROM symbols) AS n";
    assert_eq!(query(root, good), "[{\"n\":2}]");

    // Nobody reads them again, but every command can still look into them.
    assert!(!codemap(root, &[]).contains("Parse error"));
    assert!(codemap(root, &["search", "typeof"]).contains("deep.ts"));
    assert!(codemap(root, &["rename", "good", "better", "--yes"]).contains("applied 2 rows"));

    for path in deep {
        fs::write(root.join(path), "").unwrap();
    }
    codemap(root, &[]);
    assert_eq!(query(root, ERRORS), "[]");
    write();
    codemap(root, &["--files", "deep.css", "deep.ts"]);
    assert_eq!(query(root, ERRORS), TOLD);
}
