//! Who else may call a function, in the words of the answer. That none of these
//! is left out is the question of `never_complete.rs`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_impact::{Directions, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

const HANDED_ON: &str = "the whole module or object with `save` is passed on in b.ts:2";
const CERTAIN: &str = "codemap knows of no place that may call it.";
const UNKNOWN_PATH: &str =
    "1 line may take it out of a file whose path is only known when the code runs, first b.ts:1";

const CASES: &[(&str, &str, &str)] = &[
    // An object without a name.
    ("register({ save() {} });", "", "can't follow the object that holds `save` in a.ts:1"),
    ("app.save = () => {};", "", "can't follow the object that holds `save` in a.ts:1"),
    ("export default { save() {} };", "import a from './a';\nregister(a);", HANDED_ON),
    ("export default { save() {} };", "", "can't follow the object that holds `save` in a.ts:1"),
    // A part of one.
    (PARTS, "import { api } from './a';\nregister(api.files);", HANDED_ON),
    (PARTS, "import { api } from './a';\nregister(api.users);", CERTAIN),
    (PARTS, "import { api } from './a';\napi.files.last();", CERTAIN),
    // A key out of an object.
    (OBJECT, "const Keys = { S: 'save' };\n(x as any)[Keys.S]();", "`*[Keys.S]` in b.ts:2."),
    (OBJECT, "const Keys = { S: 'open' };\n(x as any)[Keys.S]();", CERTAIN),
    // A file that is only known when the code runs.
    (FUNCTION, "const { save: go } = await import(path);\ngo();", UNKNOWN_PATH),
    (FUNCTION, "const { save: go } = require(path);\ngo();", UNKNOWN_PATH),
    (FUNCTION, "const { open: go } = await import(path);\ngo();", CERTAIN),
    // The place of a use on an unknown object.
    (OBJECT, "import { api } from './a';\nconst s = api.save;\ns();", "doesn't know, in b.ts:2"),
];
const FUNCTION: &str = "export function save() {}";
const OBJECT: &str = "export const api = { save() {} };";
const PARTS: &str = "export const api = { files: { save() {}, last() {} }, users: { a: 1 } };";

#[test]
fn an_answer_names_who_else_may_hold_the_function() {
    for (own, other, expected) in CASES {
        let files = [("package.json", "{}"), ("a.ts", *own), ("b.ts", *other)];
        let answer = ask(&files, "save", "a.ts");
        assert!(answer.contains(expected), "{own}\n{other}\n\n{answer}");
    }
}

#[test]
fn no_script_uses_something_of_python() {
    let own = "class Box:\n    def turn(self): pass\ndef save(): pass\n";
    let other = "const Keys = { T: 'turn' };\n(x as any)[Keys.T]();
const { save, turn } = await import(path);\nsave();\nturn();";
    let files = [
        (".codemap/config.json", r#"{"python":true}"#),
        ("a.py", own),
        ("b.ts", other),
        ("c.ts", FUNCTION),
    ];
    for name in ["save", "turn"] {
        let answer = ask(&files, name, "a.py");
        assert!(answer.contains(CERTAIN), "{name}\n\n{answer}");
    }
    let answer = ask(&files, "save", "c.ts");
    assert!(answer.contains("first b.ts:3"), "{answer}");
}

fn ask(files: &[(&str, &str)], target: &str, in_path: &str) -> String {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    let state = root.join(".codemap");
    fs::create_dir(&state).unwrap();
    for (file, code) in files {
        fs::write(root.join(file), code).unwrap();
    }
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let index = open_current(&config, &need, &mut |_| ()).unwrap();
    let question = ImpactQuestion {
        target,
        in_path: Some(in_path),
        direction: Directions::Up,
        ..ImpactQuestion::default()
    };
    find_impact(&index.db, Some(&config), &question).unwrap().to_string()
}
