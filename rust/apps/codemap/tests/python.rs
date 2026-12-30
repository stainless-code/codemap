//! Python files next to TypeScript ones that use the same names. Codemap reads
//! what is in a Python file, but follows no import and no name out of it. So
//! what it says about the TypeScript files has to stay as it is without the
//! setting, and an answer that lacks something has to say so.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;
use std::path::{Path, PathBuf};

use project::{Answer, codemap};
use serde_json::{Value, json};
use tempfile::TempDir;

const FILES: [(&str, &str); 10] = [
    (
        "web/save.ts",
        "/** @deprecated */\nexport function save(x: number) { return load(x); }\nexport function load(x: number) { return x; }\nexport function lonely() { return 1; }\n",
    ),
    (
        "web/store.ts",
        "import { save } from './save';\nexport class Base { open() { return 1; } }\nexport class Store extends Base { put(x: number) { return save(x); } }\nexport class Shop extends Store { put(x: number) { return super.put(x); } }\n",
    ),
    (
        "web/use.ts",
        "import { save } from './save';\nimport { Store } from './store';\nexport function go() { const s = new Store(); s.put(1); return save(1); }\nexport const LIMIT = 3;\n",
    ),
    (
        "web/index.ts",
        "export * from './save';\nexport { Store as Default } from './store';\nexport { go } from './use';\n",
    ),
    ("web/save.test.ts", "import { save } from './save';\ntest('x', () => { save(2); });\n"),
    ("package.json", r#"{"name":"x","dependencies":{"react":"1"}}"#),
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
];

const LEFT_OUT: &str = "This answer leaves out what depends on imports and names in 4 Python files. Codemap reads what is in them, but doesn't follow their imports and names yet.";

const GATES: &str = r#"[
    {"name":"unused","recipe":"exported-functions-without-callers","level":"warning"},
    {"name":"long","sql":"SELECT name FROM symbols WHERE body_line_count > 100","level":"warning"}
]"#;

fn project(python: bool) -> (TempDir, PathBuf) {
    let (folder, root) = without_index(python);
    let run = codemap(&root, &["--full"]);
    assert_eq!(run.code, Some(0), "{}", run.err);
    (folder, root)
}

fn without_index(python: bool) -> (TempDir, PathBuf) {
    let (folder, root) = project::make(false);
    let setting = if python { r#""python":true,"# } else { "" };
    let config = format!("{{{setting}\"gates\":{GATES}}}");
    let write = |path: &str, text: &str| {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    };
    for (path, text) in FILES {
        write(path, text);
    }
    write(".codemap/config.json", &config);
    (folder, root)
}

/// Without rows and notes about Python files, and without ids.
fn about_typescript(answer: &Answer) -> Value {
    fn clean(value: Value) -> Value {
        match value {
            Value::Array(rows) => {
                let is_python = |row: &Value| row.to_string().contains(".py\"");
                rows.into_iter().filter(|row| !is_python(row)).map(clean).collect()
            }
            Value::Object(fields) => fields
                .into_iter()
                .filter(|(name, _)| !(name == "id" || name.ends_with("_id")))
                .filter(|(_, value)| {
                    !value.as_str().is_some_and(|text| text.contains(" Python file"))
                })
                .map(|(name, value)| (name, clean(value)))
                .collect(),
            other => other,
        }
    }
    clean(serde_json::from_str(&answer.out).unwrap_or_else(|_| json!(answer.out)))
}

fn questions() -> Vec<Vec<String>> {
    let params = |recipe: &str| match recipe {
        "call-path" => "from=go,to=load",
        "copies-of-file" | "importers-of-file" => "target=web/save.ts",
        "find-by-param-type" => "type_text=number",
        "find-call-sites" => "callee=save",
        "find-decorator-usage" => "name=x",
        "find-export-sites" | "find-references" => "name=save",
        "find-import-sites" => "imported_name=save",
        "find-jsx-usages" => "component_name=A",
        "find-symbol-references" => "name=save,file_path=web/save.ts",
        "find-text" => "text=save,in=web",
        "migrate-deprecated" => "symbol=save,replacement=lonely",
        "migrate-import-source" => "old_source=./save,new_source=./save2",
        "migrate-jsx-prop" => "old_name=b,new_name=c",
        "public-api" => "entry=web/index.ts",
        "rename-preview" => "old=save,new=save2",
        "type-ancestors" => "symbol_name=Shop",
        "type-descendants" => "symbol_name=Base",
        _ => "",
    };
    let recipes = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../templates/recipes");
    let mut questions = Vec::new();
    for file in fs::read_dir(recipes).unwrap() {
        let name = file.unwrap().file_name().into_string().unwrap();
        // Counts what is in the index, whatever the language.
        let Some(recipe) = name.strip_suffix(".sql").filter(|name| *name != "index-summary") else {
            continue;
        };
        let mut question = vec!["query", "--json", "--recipe", recipe];
        match params(recipe) {
            "" => {}
            params => question.extend(["--params", params]),
        }
        questions.push(question.into_iter().map(ToOwned::to_owned).collect());
    }
    assert!(questions.len() > 40);
    let commands = [
        "impact save --json",
        "impact Store --json",
        "impact Store.put --json --direction down",
        "impact LIMIT --json",
        "impact web/save.ts --json",
        "explore Base",
        "explore Shop.put",
        "explore lonely",
        "trace --from go --to load",
        "trace --from Store.put --to load",
        "affected web/save.ts --json",
        "rename load load2 --dry-run --json",
        "apply migrate-deprecated --params symbol=save,replacement=go --dry-run",
        "gate",
    ];
    questions.extend(commands.map(|line| line.split(' ').map(ToOwned::to_owned).collect()));
    questions
}

#[test]
fn answers_about_typescript_stay_as_they_are() {
    let (without, with) = (project(false), project(true));
    let mut wrong = Vec::new();
    for question in questions() {
        let (before, after) = (codemap(&without.1, &question), codemap(&with.1, &question));
        let is_understood = !format!("{}{}", before.out, before.err).contains("for usage");
        assert!(is_understood, "{question:?}: {}{}", before.out, before.err);
        let expected = about_typescript(&before);
        let mut found = about_typescript(&after);
        if let Value::String(text) = &mut found {
            *text = text.replace(&format!("  {LEFT_OUT}\n"), "");
        }
        if found != expected || before.code != after.code {
            wrong.push(format!("{}\n- {expected}\n+ {found}", question.join(" ")));
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n\n"));
}

/// The table in the README of `codemap_python`. The other recipes need only what
/// is in a file.
const NEED_LINKS: [&str; 27] = [
    "call-path",
    "circular-imports",
    "deprecated-symbols",
    "exported-functions-without-callers",
    "exports-by-coverage",
    "fan-in",
    "fan-out",
    "find-barrel-files",
    "find-dynamic-imports",
    "find-export-sites",
    "find-import-sites",
    "find-references",
    "find-symbol-references",
    "importers-of-file",
    "migrate-deprecated",
    "migrate-import-source",
    "package-mismatches",
    "package-usage",
    "public-api",
    "rename-preview",
    "rule-violations",
    "type-ancestors",
    "type-descendants",
    "unimported-exports",
    "unreached-files",
    "unused-imports",
    "index-summary",
];

#[test]
fn recipes_that_need_links_say_what_they_leave_out() {
    let (_folder, root) = project(true);
    let mut wrong = Vec::new();
    let summary = ["query", "--json", "--recipe", "index-summary"].map(ToOwned::to_owned);
    for question in questions().into_iter().chain([summary.to_vec()]) {
        let ["query", "--json", "--recipe", recipe, ..] =
            question.iter().map(String::as_str).collect::<Vec<_>>()[..]
        else {
            continue;
        };
        let says_so = codemap(&root, &question).err.contains(LEFT_OUT);
        if says_so != NEED_LINKS.contains(&recipe) {
            wrong.push(format!("{recipe}: {says_so}"));
        }
    }
    assert!(wrong.is_empty(), "{wrong:?}");
}

#[test]
fn what_needs_to_follow_names_is_refused_for_python() {
    let (_folder, root) = project(true);
    for (question, reason) in [
        ("impact app/save.py", "Codemap doesn't know what imports app/save.py"),
        ("trace --from only_python --to load", "Python"),
        ("rename only_python x --dry-run", "codemap doesn't follow names in Python files yet"),
        ("rename save x --define-in app/save.py --dry-run", "\"save\" is in app/save.py."),
        (
            "apply migrate-deprecated --params symbol=only_python,replacement=x --dry-run",
            "\"only_python\" is in app/save.py.",
        ),
    ] {
        let answer = codemap(&root, &question.split(' ').collect::<Vec<_>>());
        assert_eq!(answer.code, Some(1), "{question}: {}", answer.out);
        let said = format!("{}{}", answer.out, answer.err);
        assert!(said.contains(reason), "{question}: {said}");
    }
}

#[test]
fn an_empty_list_does_not_pass_for_an_answer() {
    let (_folder, root) = project(true);
    let ask = |question: &[&str]| codemap(&root, &[&["query", "--json"], question].concat());

    let importers = ask(&["--recipe", "importers-of-file", "--params", "target=app/save.py"]);
    assert_eq!(importers.out, "[]\n");
    assert!(
        importers.err.contains("Codemap can't answer this for app/save.py"),
        "{}",
        importers.err
    );
    let own = ask(&["SELECT count(*) AS n FROM dependencies"]);
    assert!(own.err.contains(LEFT_OUT), "{}", own.err);
    // What is in a file is known.
    let structure = ask(&["SELECT name FROM symbols WHERE file_path = 'app/use.py'"]);
    assert_eq!((&*structure.out, &*structure.err), ("[{\"name\":\"go\"}]\n", ""));

    let deprecated = ask(&["--recipe", "deprecated-symbols"]);
    let rows: Value = serde_json::from_str(&deprecated.out).unwrap();
    let row = rows.as_array().unwrap().iter().find(|row| row["name"] == "only_python").unwrap();
    assert_eq!((&row["uses"], &row["reason"]), (&Value::Null, &json!("unfollowed_import")));
}

/// Without an index, a question about one file reads only a part of the project.
#[test]
fn a_first_answer_says_as_much_as_a_later_one() {
    let (_folder, root) = without_index(true);
    let question = "query --json --recipe importers-of-file --params target=web/save.ts";
    let question: Vec<_> = question.split(' ').collect();
    let (first, later) = (codemap(&root, &question), codemap(&root, &question));
    assert_eq!(first.out, later.out);
    for answer in [first, later] {
        assert!(answer.err.contains(LEFT_OUT), "{}", answer.err);
    }

    // It reads only the imports of all files.
    let (_folder, root) = without_index(true);
    let question = ["affected", "app/save.py", "web/save.ts", "--json"];
    let first = codemap(&root, &question);
    assert!(!root.join(".codemap/index.db").exists());
    assert_eq!(codemap(&root, &["--full"]).code, Some(0));
    let later = codemap(&root, &question);
    assert_eq!(first.out, later.out);
    for answer in [first, later] {
        let said = answer.err;
        assert!(said.contains("nothing follows the imports in 1 Python file"), "{said}");
    }
}

#[test]
fn a_file_says_what_its_empty_lists_mean() {
    let (_folder, root) = project(true);
    let note = |path| {
        let answer = codemap(&root, &["file", path]);
        let file: Value = serde_json::from_str(&answer.out).unwrap();
        file["note"].as_str().map(ToOwned::to_owned)
    };
    assert_eq!(note("web/save.ts"), None);
    let said = note("app/save.py").unwrap();
    assert!(said.contains("doesn't follow its imports and names yet"), "{said}");
}

#[test]
fn a_gate_leaves_python_out_and_says_so_once() {
    let (_folder, root) = project(true);
    let answer = codemap(&root, &["gate"]);
    assert_eq!(answer.out.matches(LEFT_OUT).count(), 1, "{}", answer.out);
    assert!(answer.out.contains("unused (warning)  2 found"), "{}", answer.out);
}

#[test]
fn impact_names_the_callers_of_a_python_function_by_name_only() {
    let (_folder, root) = project(true);
    let answer =
        codemap(&root, &["impact", "save", "--in", "app/save.py", "--direction", "up", "--json"]);
    let found: Value = serde_json::from_str(&answer.out).unwrap();
    let said = found["answer"].as_str().unwrap();
    assert!(
        said.starts_with("Codemap can't tell for sure who calls the Python symbol `save`."),
        "{said}"
    );
    let files: Vec<_> =
        found["matches"].as_array().unwrap().iter().map(|one| &one["file_path"]).collect();
    assert_eq!(files, ["app/store.py", "app/use.py"]);
    let both = codemap(&root, &["impact", "save", "--json"]);
    assert!(both.out.contains("2 Python files define `save` too"), "{}", both.out);
}

#[test]
fn a_change_of_python_files_has_no_silent_tests() {
    let (_folder, root) = project(true);
    let answer = codemap(&root, &["affected", "app/save.py"]);
    let said = format!("{}{}", answer.out, answer.err);
    assert!(said.contains("nothing follows the imports in 1 Python file"), "{said}");
}

#[test]
fn search_knows_the_function_around_a_hit() {
    let (_folder, root) = project(true);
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
    let (_folder, root) = project(true);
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
    for config in ["{}", r#"{"python":true,"include":["app/**/*.py"]}"#] {
        write(".codemap/config.json", config);
        assert_eq!(indexed(), "[]\n", "{config}");
    }
}

/// The tables of one can't be brought up to date for the other.
#[test]
fn turning_the_setting_on_or_off_makes_a_new_index() {
    let (_folder, root) = project(true);
    let count = |root: &Path| {
        let sql = "SELECT count(*) AS n FROM symbols WHERE file_path LIKE '%.py'";
        codemap(root, &["query", "--json", "--no-auto-index", sql]).out
    };
    assert_ne!(count(&root), "[{\"n\":0}]\n");
    for (config, has_some) in [("{}", false), (r#"{"python":true}"#, true)] {
        fs::write(root.join(".codemap/config.json"), config).unwrap();
        let run = codemap(&root, &[] as &[&str]);
        assert!(run.out.contains("(full rebuild)"), "{}", run.out);
        assert_eq!(count(&root) != "[{\"n\":0}]\n", has_some, "{config}");
    }
}
