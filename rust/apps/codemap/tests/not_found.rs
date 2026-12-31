//! An answer without a match says what it can't know, so that nobody takes it
//! for "there is no such thing".

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime};

use tempfile::TempDir;

struct Answer {
    code: Option<i32>,
    out: String,
    err: String,
}

fn codemap(root: &Path, args: &[&str]) -> Answer {
    let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
        .current_dir(root)
        .env_remove("CODEMAP_STATE_DIR")
        .args(args)
        .output()
        .unwrap();
    Answer {
        code: output.status.code(),
        out: String::from_utf8(output.stdout).unwrap(),
        err: String::from_utf8(output.stderr).unwrap(),
    }
}

/// Codemap takes a folder with an index or a config for a project.
fn project() -> (TempDir, PathBuf) {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    fs::create_dir(root.join(".codemap")).unwrap();
    fs::write(root.join(".codemap/config.json"), "{}").unwrap();
    (folder, root)
}

#[test]
fn show_says_where_a_name_is_that_no_symbol_has() {
    let (_folder, root) = project();
    for (path, text) in [
        ("broken.ts", "export function before() {}\nconst x = = 1;\n"),
        ("tool.py", "def helper():\n    return 1\n"),
        ("names.ts", "function inner() {}\nexport { inner as outer };\n"),
        ("many.ts", "often;\noften;\noften;\noften;\n"),
        ("read.me", "only here\n"),
    ] {
        fs::write(root.join(path), text).unwrap();
    }
    for (name, expected) in [
        (
            "before",
            "1 line of code has it: broken.ts:1. broken.ts has a syntax error, so its symbols are unknown.",
        ),
        ("helper", "1 line of code has it: tool.py:1. Functions are unknown in .py files."),
        ("outer", "1 line of code has it: names.ts:2."),
        ("often", "4 lines of code have it, such as many.ts:1, many.ts:2, many.ts:3."),
    ] {
        let answer = codemap(&root, &["show", name]);
        let expected = format!(
            "codemap show: no symbol named \"{name}\", but {expected} See `codemap search -w '{name}'`.\n"
        );
        assert!(answer.err.ends_with(&expected), "{}", answer.err);
        assert_eq!(answer.code, Some(1));
    }
    for name in ["nowhere", "only"] {
        let answer = codemap(&root, &["show", name]);
        assert!(answer.err.contains(&format!("no symbol named \"{name}\". Try")), "{}", answer.err);
    }
}

#[test]
fn impact_trace_and_explore_say_it_too() {
    let (_folder, root) = project();
    fs::write(root.join("tool.py"), "def helper():\n    return 1\n").unwrap();
    fs::write(root.join("a.ts"), "export function known() {}\n").unwrap();
    let place = "but 1 line of code has it: tool.py:1. Functions are unknown in .py files. See `codemap search -w 'helper'`.";
    let refusal = format!("No indexed file defines \"helper\", {place}");
    let answer = codemap(&root, &["impact", "helper"]);
    assert!(answer.err.ends_with(&format!("\n{refusal}\n")), "{}", answer.err);
    for (args, expected) in [
        (&["impact", "helper", "--json"][..], refusal.clone()),
        (&["trace", "--from", "known", "--to", "helper"], refusal.clone()),
        (
            &["trace", "--from", "nowhere", "--to", "helper"],
            format!("{refusal} No indexed file defines \"nowhere\"."),
        ),
    ] {
        let answer = codemap(&root, args);
        let error: serde_json::Value = serde_json::from_str(&answer.out).unwrap();
        assert_eq!(error["error"], expected);
        assert_eq!(answer.code, Some(1));
    }
    let answer = codemap(&root, &["explore", "known", "helper", "nowhere"]);
    let found: serde_json::Value = serde_json::from_str(&answer.out).unwrap();
    let expected = format!(
        "No definition of \"helper\" in the index, {place} No definition of \"nowhere\" in the index."
    );
    assert_eq!(found["warning"], expected);
}

#[test]
fn an_expression_with_a_line_break_says_why_it_finds_nothing() {
    let (_folder, root) = project();
    fs::write(root.join("a.ts"), "one\ntwo\n").unwrap();
    let why = "Each line is searched on its own";
    for (expression, has_line_break) in
        [(r"one\ntwo", true), (r"one\r?\n", true), (r"one[^\n]x", false), (r"one\\n", false)]
    {
        let answer = codemap(&root, &["search", "--regex", expression]);
        assert!(answer.out.contains("No line matches"), "{}", answer.out);
        assert_eq!(answer.out.contains(why), has_line_break, "{}", answer.out);
    }
    assert!(!codemap(&root, &["search", "--regex", r"one(\n|$)"]).out.contains(why));
}

#[test]
fn numbers_from_before_an_edit_are_marked() {
    let (_folder, root) = project();
    let code = "export function a() {\n  return 1;\n}\n";
    for path in ["a.ts", "b.ts"] {
        fs::write(root.join(path), code).unwrap();
    }
    codemap(&root, &["--full"]);
    let report = ["a.ts", "b.ts"].map(|path| format!("SF:{path}\nDA:2,1\nend_of_record\n"));
    fs::write(root.join("lcov.info"), report.concat()).unwrap();
    codemap(&root, &["ingest-coverage", "lcov.info"]);
    let ask = || codemap(&root, &["query", "--json", "--recipe", "exports-by-coverage"]);
    let note = "a.ts has changed since coverage was measured";
    assert!(!ask().err.contains("since coverage"), "{}", ask().err);

    fs::write(root.join("a.ts"), code.replace('1', "2")).unwrap();
    let edited = File::options().write(true).open(root.join("a.ts")).unwrap();
    edited.set_modified(SystemTime::now() + Duration::from_secs(5)).unwrap();

    assert!(ask().err.contains(note), "{}", ask().err);
    assert!(codemap(&root, &["file", "a.ts"]).out.contains("\"is_outdated\": true"));
    assert!(!codemap(&root, &["file", "b.ts"]).out.contains("is_outdated"));
    let again = codemap(&root, &["ingest-coverage", "lcov.info"]);
    assert!(again.out.contains("outdated: 1 file(s) changed"), "{}", again.out);
}

/// #820: an enum member has no symbol of its own.
#[test]
fn impact_says_where_an_enum_member_is_read() {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    fs::write(root.join("a.ts"), "export enum State {\n  Open,\n  Gone,\n}\n").unwrap();
    fs::write(root.join("c.ts"), "enum State { Open }\nState.Open;\n").unwrap();
    let uses =
        "import { State as S } from './a';\nlet one = S.Open;\nlet two: S.Open = S['Open'];\n";
    fs::write(root.join("b.ts"), uses).unwrap();
    for (args, expected) in [
        (&["State.Open"][..], "It is used in 3 lines of 2 files."),
        (&["State.Open", "--in", "a.ts"], "It is used in 2 lines of 1 file."),
        (&["State.Open", "--in", "a.ts"], "3: let two: S.Open = S['Open'];"),
        (&["State.Gone"], "is a member of an enum, and codemap knows of no use of it."),
        (&["State.Gone", "--direction", "down"], "`State.Gone` calls nothing in the index."),
    ] {
        let answer = codemap(&root, &[&["impact"], args].concat());
        assert!(answer.out.contains(expected), "{args:?}: {}{}", answer.out, answer.err);
        assert_eq!(answer.code, Some(0), "{args:?}");
    }
    let json = codemap(&root, &["impact", "State.Open", "--in", "a.ts", "--json"]).out;
    let json: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(json["target"]["property_kind"], "enum_member");
    assert_eq!(json["target"]["member_of"], "State");
    assert_eq!(json["summary"]["uses"], 2);
    let first = &json["matches"][0];
    assert_eq!((&first["edge"], &first["line_start"]), (&"used_by".into(), &2.into()));

    let missing = codemap(&root, &["impact", "State.Nope"]);
    assert!(missing.err.contains("The enum `State` in a.ts:1 has no member `Nope`."));
    assert_eq!(missing.code, Some(1));
    let explored = codemap(&root, &["explore", "State.Gone"]);
    let says = "`impact State.Gone` lists where code reads it.";
    assert!(explored.out.contains(says) || explored.err.contains(says), "{}", explored.err);
}

#[test]
fn file_says_what_may_be_meant() {
    let (_folder, root) = project();
    fs::create_dir_all(root.join("src/ui")).unwrap();
    fs::write(root.join("src/ui/button.ts"), "export const a = 1;\n").unwrap();
    for (asked, expected) in [
        (
            "src/ui/buton.ts",
            "`src/ui/buton.ts` isn't in the index. Did you mean `src/ui/button.ts`?",
        ),
        (
            "src/ui/zebra.ts",
            "`src/ui/zebra.ts` isn't in the index. The nearest folder is `src/ui/`.",
        ),
        ("src/", "`src/` is a folder. Name one file, such as `src/ui/button.ts`."),
        ("../outside.ts", "`../outside.ts` isn't in the index.\"}"),
    ] {
        let answer = codemap(&root, &["file", asked]);
        assert!(answer.out.contains(expected), "{asked}: {}", answer.out);
        assert_eq!(answer.code, Some(1));
    }
}

/// SvelteKit writes the tsconfig with `$lib` when somebody installs it.
#[test]
fn affected_names_imports_through_an_alias_that_nobody_can_follow() {
    let (_folder, root) = project();
    fs::create_dir_all(root.join("src/lib")).unwrap();
    for (path, code) in [
        ("tsconfig.json", "{ \"extends\": \"./.svelte-kit/tsconfig.json\" }"),
        ("src/lib/api.ts", "export const api = 1;\n"),
        ("src/lib/other.ts", "import { api } from \"./api\";\nexport const other = api;\n"),
        ("src/lib/alone.ts", "export const alone = 1;\n"),
        ("src/page.ts", "import { other } from \"$lib/other\";\nother;\n"),
        ("src/page.test.ts", "import \"./page\";\ntest(\"page\", () => {});\n"),
        ("src/zod.ts", "import { z } from \"zod\";\nz;\n"),
    ] {
        fs::write(root.join(path), code).unwrap();
    }
    let warning = "`$lib/other` in src/page.ts leads to no file, and may mean one that this change reaches, so tests may be missing.";
    for (asked, is_open) in [
        ("src/lib/other.ts", true),
        ("src/lib/api.ts", true),
        ("src/lib/alone.ts", false),
        ("src/zod.ts", false),
    ] {
        for options in [&[][..], &["--json", "--with-summary"]] {
            let answer = codemap(&root, &[&["affected", asked], options].concat());
            let says = format!("{}{}", answer.out, answer.err);
            assert_eq!(says.contains(warning), is_open, "{asked}: {says}");
            if !options.is_empty() {
                assert_eq!(answer.out.contains("\"unresolved\""), is_open, "{}", answer.out);
            }
        }
    }
}

/// Functions had this note before. Nothing calls these, but something may use them.
#[test]
fn impact_names_unread_imports_of_a_constant_a_type_and_an_enum() {
    let (_folder, root) = project();
    for (path, code) in [
        (
            "a.ts",
            "export const most = 3;\nexport interface Shop {}\nexport enum State { Open }\nexport const alone = 1;\n",
        ),
        (
            "b.ts",
            "import { most, State } from \"$lib/a\";\nimport type { Shop } from \"$lib/a\";\nimport { alone } from \"./a\";\n",
        ),
        (
            "c.vue",
            "<script setup lang=\"ts\">\nimport { most } from \"./a\";\n</script>\n<template lang=\"pug\"></template>\n",
        ),
    ] {
        fs::write(root.join(path), code).unwrap();
    }
    let nowhere = "1 file imports its name from a path that leads to no file, first b.ts";
    let component = "1 file whose calls codemap doesn't read imports it, first c.vue:2";
    for (asked, expected) in [
        ("most", format!("Uses may be missing: {component}, and {nowhere}:1")),
        ("Shop", format!("Uses may be missing: {nowhere}:2")),
        ("State", format!("Uses may be missing: {nowhere}:1")),
        ("State.Open", format!("Uses may be missing: {nowhere}:1")),
    ] {
        let answer = codemap(&root, &["impact", asked]);
        assert!(answer.out.contains(&expected), "{asked}: {}", answer.out);
        let json = codemap(&root, &["impact", asked, "--json"]).out;
        assert!(json.contains("\"terminated_by\":\"not_everything_checked\""), "{asked}: {json}");
    }
    let alone = codemap(&root, &["impact", "alone"]).out;
    assert!(!alone.contains("missing"), "{alone}");
}

/// Without a `describe` or a `test` in it, only its name says that it is one.
#[test]
fn a_test_is_known_by_its_name_alone() {
    let (_folder, root) = project();
    fs::write(root.join("a.js"), "export const a = 1;\n").unwrap();
    let endings = ["js", "mjs", "cjs", "ts", "mts", "cts"];
    let names = endings.iter().flat_map(|end| [format!("a.test.{end}"), format!("a.spec.{end}")]);
    let names: Vec<String> = names.chain(["_test.mjs".to_owned()]).collect();
    for name in &names {
        fs::write(root.join(name), "import { a } from \"./a.js\";\nassert(a);\n").unwrap();
    }
    let answer = codemap(&root, &["affected", "a.js"]);
    for name in &names {
        assert!(answer.out.contains(&format!("{name}\t")), "{name}: {}", answer.out);
    }
}

/// The members of a `type` are no symbols, and somebody asks for them all the same.
#[test]
fn a_member_of_a_type_is_known() {
    let (_folder, root) = project();
    let types = "export type Shape = {\n  width?: number;\n};\n";
    fs::write(root.join("types.ts"), types).unwrap();
    let show = codemap(&root, &["show", "Shape.width"]);
    let expected = "`Shape.width` is a member of the type in types.ts:2: `width: number`. Show the whole type with the name `Shape`.\n";
    assert!(show.err.ends_with(expected), "{}", show.err);
    let trace = codemap(&root, &["trace", "--from", "Shape.width", "--to", "Shape"]);
    let expected = "is a member of the type in types.ts:2, which has no callers";
    assert!((trace.err + &trace.out).contains(expected));
    let impact = codemap(&root, &["impact", "Shape.width"]);
    assert!(impact.out.starts_with("`Shape.width` is a member of a type"), "{}", impact.out);
}
