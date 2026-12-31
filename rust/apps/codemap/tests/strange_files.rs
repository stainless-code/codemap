//! Files that look too deep and aren't, and one that really can't be read.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;
use std::process::Command;

/// Has time enough on a slow machine too: most tests here aren't about the time.
fn codemap(root: &Path, args: &[&str]) -> String {
    codemap_within(root, args, "120000")
}

fn codemap_within(root: &Path, args: &[&str], milliseconds_for_a_file: &str) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .args(["--root", root.to_str().unwrap()])
        .env("CODEMAP_PARSE_TIMEOUT_MS", milliseconds_for_a_file)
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
    let run = codemap(root, &["--full"]);
    assert!(!run.contains("Parse error"), "{run}");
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
    let run = codemap_within(root, &["--full"], "10000");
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

#[test]
fn a_file_with_a_mistake_is_named_until_it_is_right() {
    const ERRORS: &str = "SELECT file_path, line FROM parse_errors";
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("broken.ts"), "\nexport const broken = ;\n").unwrap();
    let run = codemap(root, &["--full"]);
    assert!(run.contains("1 file(s) with parse errors: broken.ts"), "{run}");
    assert_eq!(query(root, ERRORS), "[{\"file_path\":\"broken.ts\",\"line\":2}]");
    assert!(codemap(root, &["context"]).contains("\"parse_error_files\": 1"));

    fs::write(root.join("broken.ts"), "export const fixed = 1;\n").unwrap();
    let run = codemap(root, &[]);
    assert!(!run.contains("parse errors"), "{run}");
    assert_eq!(query(root, ERRORS), "[]");
    assert!(!codemap(root, &["context"]).contains("\"parse_error_files\": 1"));
}

/// It isn't in the index, and no mistake in the code either.
#[cfg(unix)]
#[test]
fn a_file_that_nobody_may_read_is_read_as_soon_as_one_may() {
    use std::os::unix::fs::PermissionsExt as _;

    const FILES: &str = "SELECT path, (SELECT count(*) FROM parse_errors) AS errors FROM files";
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let locked = root.join("locked.js");
    let set_mode = |mode| fs::set_permissions(&locked, fs::Permissions::from_mode(mode)).unwrap();
    fs::write(root.join("a.ts"), "").unwrap();
    fs::write(&locked, "export const secret = 1;\n").unwrap();
    set_mode(0o000);
    // Nothing is locked for the administrator.
    if fs::read(&locked).is_ok() {
        return;
    }
    let warning = "Warning: 1 file(s) could not be read (permission denied): locked.js\n";
    let run = codemap(root, &["--full"]);
    assert!(run.contains(warning), "{run}");
    let rows = codemap(root, &["query", "--json", "--no-auto-index", FILES]);
    assert_eq!(rows, "[{\"path\":\"a.ts\",\"errors\":0}]\n");

    set_mode(0o644);
    let run = codemap(root, &[]);
    assert!(!run.contains("could not be read"), "{run}");
    assert_eq!(query(root, "SELECT name FROM symbols"), "[{\"name\":\"secret\"}]");
}
