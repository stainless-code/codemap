//! `unused-imports` and what a module does when it is loaded: the statement can
//! only go completely if the program doesn't notice.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use project::codemap;
use serde_json::{Value, json};

const INIT: &str = "globalThis.READY = true;\nexport const unused = 1;\n";
const QUIET: &str = "export const quiet = 1;\n";

/// `after_pattern`, `why` and `seen_at` of each changed line.
fn edits(files: &Value) -> Vec<String> {
    let (_folder, top) = project::make(true);
    let step: project::Step = serde_json::from_value(json!({ "write": files })).unwrap();
    step.apply(&top);
    let answer = codemap(&top, &["query", "--json", "--recipe", "unused-imports"]);
    let rows: Vec<Value> = serde_json::from_str(&answer.out).unwrap();
    let text = |value: &Value| value.as_str().unwrap_or("-").to_owned();
    rows.iter()
        .map(|row| ["after_pattern", "why", "seen_at"].map(|name| text(&row[name])).join(" | "))
        .collect()
}

#[test]
fn a_file_that_does_something_is_still_loaded() {
    let files = |app: &str| json!({ "init.js": INIT, "quiet.js": QUIET, "app.js": app });
    let after = "import \"./init.js\"; | runs_when_loaded | init.js";
    assert_eq!(edits(&files("import { unused } from \"./init.js\";\nrun();\n")), [after]);
    assert_eq!(
        edits(&files("import {\n  unused\n} from \"./init.js\";\nrun();\n")),
        [after, " | runs_when_loaded | init.js", " | runs_when_loaded | init.js",]
    );
    // Another statement loads it anyway.
    let twice = "import { unused } from \"./init.js\";\nimport \"./init.js\";\nrun();\n";
    assert_eq!(edits(&files(twice)), [" | no_use_found | -"]);
    let used = "import { unused, other } from \"./init.js\";\nrun(other);\n";
    assert_eq!(edits(&files(used)), ["import { other } from \"./init.js\"; | no_use_found | -"]);
    let quiet = "import { quiet } from \"./quiet.js\";\nimport \"./init.js\";\nrun();\n";
    assert_eq!(edits(&files(quiet)), [" | no_use_found | -"]);
}

#[test]
fn typescript_drops_such_an_import_by_itself() {
    let edits = |options: &str| {
        edits(&json!({
            "tsconfig.json": format!("{{\"compilerOptions\": {{{options}}}}}"),
            "init.ts": INIT,
            "app.ts": "import { unused } from \"./init\";\nexport const app = 1;\n",
        }))
    };
    assert_eq!(edits(""), [" | no_use_found | -"]);
    let kept = ["import \"./init\"; | runs_when_loaded | init.ts"];
    assert_eq!(edits("\"verbatimModuleSyntax\": true"), kept);
}

#[test]
fn a_package_says_whether_it_does_something() {
    let edits = |manifest: Option<&str>| {
        let mut files = json!({
            "package.json": r#"{"dependencies":{"lib":"1.0.0"}}"#,
            "app.js": "import { readFile } from \"node:fs\";\nimport { a } from \"lib/part\";\nrun();\n",
        });
        if let Some(manifest) = manifest {
            files["node_modules/lib/package.json"] = manifest.into();
        }
        edits(&files)
    };
    let quiet = "export {}; | no_use_found | -";
    let kept = "import \"lib/part\"; | runs_when_loaded | -";
    assert_eq!(edits(None), [" | no_use_found | -", kept]);
    assert_eq!(edits(Some(r#"{"name":"lib"}"#)), [" | no_use_found | -", kept]);
    let says_no = r#"{"name":"lib","sideEffects":false}"#;
    assert_eq!(edits(Some(says_no)), [quiet, " | no_use_found | -"]);
}
