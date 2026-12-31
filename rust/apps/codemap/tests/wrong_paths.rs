//! A pattern or a path that fits no file. Its rule or gate then never finds
//! anything, which looks like clean code.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::path::{Path, PathBuf};

use project::{Answer, codemap};
use serde_json::{Value, json};
use tempfile::TempDir;

const VIOLATION: &str = "import { db } from \"../server/db\";\nconsole.log(db);\n";

fn step(config: &Value, files: &Value) -> project::Step {
    let mut write = files.clone();
    write[".codemap/config.json"] = config.to_string().into();
    write[".gitignore"] = ".codemap/index.*\n.codemap/audit-cache/\n".into();
    let step = json!({ "write": write, "commitAllAt": "2026-01-02T00:00:00Z" });
    serde_json::from_value(step).unwrap()
}

fn project(config: &Value) -> (TempDir, PathBuf) {
    let (folder, top) = project::make(true);
    let files = json!({ "src/ui/a.ts": VIOLATION, "src/server/db.ts": "export const db = 1;\n" });
    step(config, &files).apply(&top);
    (folder, top)
}

fn boundary(from: &str) -> Value {
    json!({ "name": "ui", "from_glob": from, "to_glob": "src/server/**" })
}

fn with_gate(boundaries: &Value) -> Value {
    json!({
        "boundaries": boundaries,
        "gates": [{ "name": "walls", "recipe": "rule-violations", "level": "error" }],
    })
}

fn gate(root: &Path, args: &[&str]) -> Answer {
    codemap(root, &[&["gate"], args].concat())
}

const TYPO: &str = "The boundary rule \"ui\" can't find anything: its \"from_glob\" pattern \"src/iu/**\" matches no indexed file. Did you mean `src/ui/**`?";

#[test]
fn a_gate_is_not_green_when_its_only_rule_fits_no_file() {
    let (_folder, root) = project(&with_gate(&json!([boundary("src/iu/**")])));
    let answer = gate(&root, &[]);
    assert_eq!(answer.code, Some(1), "{}", answer.out);
    assert!(answer.out.contains(&format!("can't run: recipe: {TYPO}")), "{}", answer.out);

    let query = codemap(&root, &["query", "--summary", "--json", "--recipe", "rule-violations"]);
    assert!(query.err.contains(TYPO), "{}", query.err);
    assert_eq!(query.out, "{\"count\":null}\n");
}

#[test]
fn with_another_rule_that_works_it_is_a_message() {
    let other = json!({ "name": "other", "from_glob": "src/server/*", "to_glob": "src/ui/*" });
    let (_folder, root) = project(&with_gate(&json!([boundary("src/iu/**"), other])));
    let answer = gate(&root, &[]);
    assert_eq!(answer.code, Some(0), "{}", answer.out);
    assert!(answer.out.contains(TYPO), "{}", answer.out);
}

#[test]
fn a_rule_that_fits_says_nothing() {
    let (_folder, root) = project(&with_gate(&json!([boundary("src/ui/**")])));
    let answer = gate(&root, &[]);
    assert!(answer.out.contains("1 found"), "{}", answer.out);
    assert!(!answer.out.contains("matches no"), "{}", answer.out);
    assert!(!codemap(&root, &["--full"]).err.contains("matches no"));
}

/// Whoever renames a folder changes the pattern in the same commit. The old
/// one counts until the merge, and must not stop them.
#[test]
fn a_change_may_rename_a_folder_together_with_its_rule() {
    let (_folder, root) = project(&with_gate(&json!([boundary("src/ui/**")])));
    let moved = |config: &Value| {
        step(config, &json!({ "src/view/a.ts": VIOLATION })).apply(&root);
    };
    std::fs::remove_file(root.join("src/ui/a.ts")).unwrap();
    moved(&with_gate(&json!([boundary("src/ui/**")])));
    let forgotten = gate(&root, &["--base", "HEAD~1"]);
    assert_eq!(forgotten.code, Some(1), "{}", forgotten.out);
    assert!(forgotten.out.contains("can't run"), "{}", forgotten.out);

    moved(&with_gate(&json!([boundary("src/view/**")])));
    let repaired = gate(&root, &["--base", "HEAD~2"]);
    assert_eq!(repaired.code, Some(0), "{}", repaired.out);
    assert!(repaired.out.contains("matches no indexed file"), "{}", repaired.out);
}

#[test]
fn a_folder_in_the_parameters_of_a_gate_has_to_be_there() {
    let config = |prefix: &str| {
        json!({ "gates": [{
            "name": "unused", "recipe": "unimported-exports", "level": "warning", "max": 9,
            "params": { "path_prefix": prefix },
        }] })
    };
    let (_folder, root) = project(&config("src/sever/"));
    let answer = gate(&root, &[]);
    assert_eq!(answer.code, Some(1), "{}", answer.out);
    let expected = "src/sever/ isn't in the index, so this empty list says nothing about it. Check the path. Did you mean `src/server/`?";
    assert!(answer.out.contains(expected), "{}", answer.out);

    let (_folder, root) = project(&config("src/ser"));
    assert_eq!(gate(&root, &[]).code, Some(0));
}

#[test]
fn an_empty_answer_about_a_path_says_if_nothing_is_there() {
    let (_folder, root) = project(&json!({}));
    codemap(&root, &["--full"]);
    for (recipe, params, expected) in [
        ("importers-of-file", "target=src/server/bd.ts", "Did you mean `src/server/db.ts`?"),
        ("importers-of-file", "target=src/server", "`target` takes a file, and this is a folder."),
        ("unused-imports", "in_file=src/iu", "Did you mean `src/ui`?"),
        ("public-api", "entry=src/nothing.ts", "The nearest folder is `src/`."),
    ] {
        let answer = codemap(&root, &["query", "--recipe", recipe, "--params", params]);
        assert!(answer.err.contains(expected), "{recipe} {params}: {}", answer.err);
        assert!(answer.err.contains("isn't in the index"), "{recipe} {params}: {}", answer.err);
    }
    for (recipe, params) in [
        ("importers-of-file", "target=src/ui/a.ts"),
        ("unused-imports", "in_file=src/ui"),
        ("unused-imports", "in_file=src/ui/a.ts"),
        ("circular-imports", "include_type_only=true"),
    ] {
        let answer = codemap(&root, &["query", "--recipe", recipe, "--params", params]);
        assert!(!answer.err.contains("isn't in the index"), "{recipe} {params}: {}", answer.err);
    }
}

#[test]
fn the_command_that_indexes_checks_every_pattern_of_the_config() {
    let (_folder, root) = project(&json!({
        "boundaries": [boundary("src/iu/**")],
        "rules": [{ "kind": "banned-import", "name": "no lodash", "from": "lib/**", "source": "lodash*" }],
        "entryFiles": ["src/server/bd.ts"],
        "testReads": [{ "test": "src/ui/b.ts", "globs": ["src/sever/**"] }],
    }));
    for args in [&["--full"][..], &[]] {
        let said = codemap(&root, args).err;
        for expected in [
            TYPO,
            "The banned-import rule \"no lodash\" can't find anything: its \"from\" pattern \"lib/**\" matches no indexed file.",
            "The \"entryFiles\" pattern \"src/server/bd.ts\" matches no indexed file. Did you mean `src/server/db.ts`? Fix or remove it in the Codemap config.",
            "testReads entry for src/ui/b.ts: test file not found. Did you mean `src/ui/a.ts`?",
            "testReads entry for src/ui/b.ts: glob \"src/sever/**\" matches no file. Did you mean `src/server/**`?",
        ] {
            assert!(said.contains(expected), "{expected}\n{said}");
        }
    }
}
