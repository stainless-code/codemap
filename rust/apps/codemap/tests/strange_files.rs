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

/// Hardly any of this runs, but each of it can stand there for a moment while
/// somebody types. One circle without an end would be the end of the whole index.
#[test]
fn javascript_that_leads_to_itself_ends() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let in_js = [
        "const a = () => a; a()();",
        "const a = b; const b = a; a.x();",
        "const a = b.y(); const b = a.y(); a.x();",
        "const a = a.a.a; a.x();",
        "const { a } = a; a.x();",
        "const a = [a][0]; a.x();",
        "const a = await a; a.x();",
        "var api = { save: api.save, load() { return this.load(); } }; api.save(); api.load();",
        "const a = { x: b.x }; const b = { x: a.x }; a.x(); b.x.x();",
        "const a = { get x() { return a.x; } }; a.x();",
        "const a = { x: { y: a.x } }; a.x.y.y();",
        "const a = { x: make(a.x) }; const make = (one) => one; a.x();",
        "function make() { return make; } make()()();",
        "function make() { return { make: make().make }; } make().make();",
        "class A extends A { x = new A().x; } new A().x();",
        "class A extends B {} class B extends A { x = this.x; } new A().x();",
        "import * as own from './js16'; export * from './js16'; own.own.own.x();",
        "module.exports = module.exports; module.exports.x();",
    ];
    let in_ts = [
        "type T = T; let a: T; a.x();",
        "type T = U; type U = T; let a: T; a.x();",
        "type T = T['x']; let a: T; a.x();",
        "type T = { x: T['x'] }; let a: T; a.x();",
        "interface I extends I {} let a: I; a.x();",
        "const a: T = a; type T = typeof a; a.x();",
        "type T = Omit<T, 'x'>; let a: T; a.x();",
    ];
    for (number, code) in in_js.iter().enumerate() {
        fs::write(root.join(format!("js{number}.js")), code).unwrap();
    }
    for (number, code) in in_ts.iter().enumerate() {
        fs::write(root.join(format!("ts{number}.ts")), code).unwrap();
    }
    fs::write(
        root.join("Own.vue"),
        "<script setup>\nimport Own from './Own.vue';\nconst p = defineProps(p), a = { x: a.x };\n</script>\n<template><Own :a=\"a.x()\" /></template>\n",
    )
    .unwrap();
    questions_end(root);
}

#[test]
fn code_of_other_languages_that_leads_to_itself_ends() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let in_python = [
        "from py0 import *\nimport py0\npy0.py0.x()",
        "class A(A): pass\nA().x()",
        "class A(B): pass\nclass B(A):\n    def y(self): super().x(); self.x()",
        "a = b\nb = a\na.x()",
        "def f(a: f) -> f: return f(a).x\nf(f).x()",
        "class A:\n    own = own\n    def __init__(self): self.a = self.a; self.a.x()",
    ];
    for (number, code) in in_python.iter().enumerate() {
        fs::write(root.join(format!("py{number}.py")), code).unwrap();
    }
    let in_go = [
        "type A A\nfunc f(a A) { a.x() }",
        "type A = B\ntype B = A\nfunc f(a A) { a.x() }",
        "type A struct { *A; B }\ntype B struct { A }\nfunc f(a A) { a.x() }",
        "type A interface { A }\nfunc f(a A) { a.x() }",
        "type A map[string]A\nfunc f(a A) { a[\"a\"][\"b\"].x() }",
        "var a = a.y()\nfunc f() { a.x() }",
        "var a = b\nvar b = a\nfunc f() { a.x() }",
        "var a = b.y().z\nvar b = a.y().z\nfunc f() { a.x() }",
        "func a() A { return a().a() }",
    ];
    fs::write(root.join("go.mod"), "module own\n").unwrap();
    for (number, code) in in_go.iter().enumerate() {
        fs::create_dir(root.join(format!("go{number}"))).unwrap();
        let code = format!("package own\n{code}\n");
        fs::write(root.join(format!("go{number}/own.go")), code).unwrap();
    }
    fs::write(root.join("Cargo.toml"), "[package]\nname = \"own\"\n[lib]\npath = \"lib.rs\"\n")
        .unwrap();
    fs::write(
        root.join("lib.rs"),
        "pub use self::A as A; type T = T; type U = V; type V = U; struct S(S); static X: T = X;
        impl std::ops::Deref for S { type Target = S; fn deref(&self) -> &S { self } }
        trait R: R { type O; fn own(&self) -> Self::O; }
        fn f(s: S, t: T, u: U) { s.x(); t.x(); u.x(); X.x(); let a = a.y(); a.x(); f().x(); }
        mod inside { pub use super::*; pub use super::inside; }
        macro_rules! m { () => { m!() } } m!();",
    )
    .unwrap();
    fs::write(
        root.join("Own.java"),
        "class A extends B { A a = a.a; } class B extends A { void f() { x(); a.x(); var b = b.y(); b.x(); } }
        interface I extends I { I own(); } class C<T extends T> { T t; void f() { t.x(); } }",
    )
    .unwrap();
    let settings = r#"{ "python": true, "go": true, "rust": true, "moreLanguages": true }"#;
    fs::create_dir(root.join(".codemap")).unwrap();
    fs::write(root.join(".codemap/config.json"), settings).unwrap();
    questions_end(root);
    let of_go = query(root, "SELECT count(*) AS n FROM files WHERE path LIKE '%.go'");
    assert_eq!(of_go, "[{\"n\":9}]");
}

/// A new index, and the questions that follow the same circles.
fn questions_end(root: &Path) {
    codemap(root, &["--full"]);
    for name in ["a", "A", "x", "make"] {
        let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
            .args(["--root", root.to_str().unwrap(), "impact", name])
            .output()
            .unwrap();
        assert!(output.status.code().is_some(), "{name}: {output:?}");
    }
}
