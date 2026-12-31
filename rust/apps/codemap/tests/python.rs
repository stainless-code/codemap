//! Python files next to TypeScript ones. See `mixed`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod mixed;
#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;
use std::path::Path;

use mixed::Mixed;
use project::codemap;
use serde_json::{Value, json};

const PYTHON: Mixed = Mixed {
    setting: "python",
    name: "Python",
    ending: ".py",
    files: &[
        (
            "app/save.py",
            "from .use import go\n\ndef save(x):\n    return load(x)\n\ndef load(x):\n    return x\n\ndef lonely():\n    return 1\n\ndef only_python():\n    \"\"\"@deprecated\"\"\"\n",
        ),
        (
            "app/store.py",
            "from save import save, load\nfrom react import Base\nimport web.save\n\nclass Store(Base):\n    def put(self, x):\n        return save(x)\n\nclass Shop(Store):\n    def put(self, x):\n        return super().put(x)\n",
        ),
        (
            "app/use.py",
            "from web.store import Store, go, LIMIT\nimport react\n\ndef go():\n    Store().put(1)\n    return save(1)\n",
        ),
        ("app/broken.py", "def save(:\n    pass\n"),
    ],
};

#[test]
fn answers_about_typescript_stay_as_they_are() {
    PYTHON.assert_that_answers_about_typescript_stay();
}

#[test]
fn recipes_that_are_only_for_scripts_say_so() {
    PYTHON.assert_that_recipes_for_scripts_say_so();
}

#[test]
fn what_does_not_edit_python_says_so() {
    let (_folder, root) = PYTHON.project(true);
    let migrate = "apply migrate-deprecated --params symbol=only_python,replacement=x --dry-run";
    let answer = codemap(&root, &migrate.split(' ').collect::<Vec<_>>());
    assert_eq!(answer.code, Some(1), "{}", answer.out);
    let reason = "\"only_python\" is in app/save.py. codemap doesn't edit Python files yet";
    assert!(format!("{}{}", answer.out, answer.err).contains(reason), "{}", answer.err);
    let preview = "query --recipe rename-preview --params old=only_python,new=x";
    let answer = codemap(&root, &preview.split(' ').collect::<Vec<_>>());
    assert!(answer.err.contains("it is a symbol of Python, which these rows don't know."));
    fs::write(root.join("app/tidy.py"), "import os\nimport json\ndef tidy(): pass\n").unwrap();
    let answer = codemap(&root, &["apply", "unused-imports", "--dry-run"]).out;
    assert!(
        answer.contains("Left out: 7 in Python files, which codemap doesn't edit yet."),
        "{answer}"
    );
}

/// Without an index, a question about one file reads only a part of the project.
#[test]
fn a_first_answer_says_as_much_as_a_later_one() {
    for target in ["web/save.ts", "app/save.py"] {
        let (_folder, root) = PYTHON.without_index(true);
        let params = format!("target={target}");
        let question = ["query", "--json", "--recipe", "importers-of-file", "--params", &params];
        let (first, later) = (codemap(&root, &question), codemap(&root, &question));
        assert_eq!(first.out, later.out);
        assert!(first.out.contains("store."), "{}", first.out);
    }

    // It reads only the imports of all files.
    let (_folder, root) = PYTHON.without_index(true);
    let question = ["affected", "app/save.py", "web/save.ts", "--json"];
    let first = codemap(&root, &question);
    assert!(!root.join(".codemap/index.db").exists());
    assert_eq!(codemap(&root, &["--full"]).code, Some(0));
    let later = codemap(&root, &question);
    assert_eq!(first.out, later.out);
    assert!(first.err.ends_with(&later.err), "{}{}", first.err, later.err);
}

#[test]
fn search_knows_the_function_around_a_hit() {
    let (_folder, root) = PYTHON.project(true);
    let answer = codemap(&root, &["search", "save(x)", "--in", "app"]);
    assert!(answer.out.contains("  put  6-7  in Store\n    7: return save(x)"), "{}", answer.out);
    assert!(!answer.out.contains("Functions are unknown"), "{}", answer.out);
}

#[test]
fn a_python_function_has_a_value_from_before_the_change() {
    let (_folder, root) = project::make(true);
    let config = r#"{"python":true}"#;
    let commit = json!({
        "write": {".codemap/config.json": config, "a.py": "def old(a):\n    if a:\n        return a\n"},
        "commitAllAt": "2026-01-02T00:00:00Z",
    });
    serde_json::from_value::<project::Step>(commit).unwrap().apply(&root);
    let now = "def old(a, b):\n    if a:\n        if b:\n            return a\n\ndef new(a):\n    if a:\n        return a\n";
    fs::write(root.join("a.py"), now).unwrap();
    let recipe = "functions-by-cognitive-complexity";
    let answer = codemap(
        &root,
        &["query", "--json", "--recipe", recipe, "--params", "min_score=1", "--base", "HEAD"],
    );
    let rows: Value = serde_json::from_str(&answer.out).unwrap();
    let values = |row: &Value| {
        (row["name"].clone(), row["cognitive_complexity"].clone(), row["base_value"].clone())
    };
    let found: Vec<_> = rows.as_array().unwrap().iter().map(values).collect();
    assert_eq!(found, [(json!("old"), json!(3), json!(1)), (json!("new"), json!(1), Value::Null)]);
}

#[test]
fn a_script_without_an_ending_counts_by_its_first_line() {
    let (_folder, root) = PYTHON.project(true);
    let write = |path: &str, text: &str| {
        fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
        fs::write(root.join(path), text).unwrap();
    };
    let indexed = || {
        let sql = "SELECT path FROM files WHERE path GLOB 'bin/*' OR path GLOB '*/bin/*'";
        codemap(&root, &["query", "--json", sql]).out
    };
    write("bin/serve", "#!/usr/bin/env python3\ndef serve():\n    pass\n");
    write("bin/deploy", "#!/bin/sh\n");
    write("bin/LICENSE", "python\n");
    write("venv/bin/pip", "#!/usr/bin/python\n");
    assert_eq!(indexed(), "[{\"path\":\"bin/serve\"}]\n");
    assert!(codemap(&root, &["show", "serve"]).out.contains("bin/serve:2-3"));
    let hit = codemap(&root, &["search", "pass", "--in", "bin"]).out;
    assert!(hit.contains("  serve  2-3"), "{hit}");

    write("bin/serve", "#!/bin/sh\n");
    write("bin/deploy", "#!/usr/bin/env python3\n");
    assert_eq!(indexed(), "[{\"path\":\"bin/deploy\"}]\n");
    let named = codemap(&root, &["--files", "bin/deploy", "app/use.py"]);
    assert!(!format!("{}{}", named.out, named.err).contains("as text"), "{}", named.out);

    // Without the setting, or with a list of one's own, they are no business of codemap.
    for config in [r#"{"python":false}"#, r#"{"include":["app/**/*.py"]}"#] {
        write(".codemap/config.json", config);
        assert_eq!(indexed(), "[]\n", "{config}");
    }
}

/// The tables of one can't be brought up to date for the other.
#[test]
fn turning_the_setting_on_or_off_makes_a_new_index() {
    let (_folder, root) = PYTHON.project(true);
    let count = |root: &Path| {
        let sql = "SELECT count(*) AS n FROM symbols WHERE file_path LIKE '%.py'";
        codemap(root, &["query", "--json", "--no-auto-index", sql]).out
    };
    assert_ne!(count(&root), "[{\"n\":0}]\n");
    for (config, has_some) in [(r#"{"python":false}"#, false), ("{}", true)] {
        fs::write(root.join(".codemap/config.json"), config).unwrap();
        let run = codemap(&root, &[] as &[&str]);
        assert!(run.out.contains("(full rebuild)"), "{}", run.out);
        assert_eq!(count(&root) != "[{\"n\":0}]\n", has_some, "{config}");
    }
}
