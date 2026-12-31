//! Imports through an alias that nobody can follow, in the answers about a file.

use serde_json::{Value, json};

use crate::repository::Project;

/// `@` is known to a program that nobody runs.
const FILES: [(&str, &str); 5] = [
    ("vite.config.js", "export default { resolve: { alias: { \"@\": find(\"src\") } } };\n"),
    ("src/u.js", "export function f() {}\n"),
    ("src/main.js", "\nimport { f } from \"@/u\";\nf();\n"),
    ("src/other.js", "export const other = 1;\n"),
    ("src/near.js", "import { other } from \"./other\";\nother;\n"),
];

fn impact(project: &Project, file: &str) -> Value {
    serde_json::from_str(&project.codemap(&["impact", file, "--json"]).out).unwrap()
}

fn importers(project: &Project, file: &str) -> String {
    let target = format!("target={file}");
    let answer =
        project.codemap(&["query", "--recipe", "importers-of-file", "--params", &target, "--json"]);
    answer.notes
}

#[test]
fn an_import_that_leads_nowhere_may_mean_the_file() {
    let project = Project::new(&FILES);
    let found = impact(&project, "src/u.js");
    assert_eq!(found["answer"], "No file imports `src/u.js`.");
    let expected = "`@/u` in `src/main.js:2` leads to no file, and may mean `src/u.js`. So importers may be missing.";
    assert_eq!(found["note"], expected);
    assert_eq!(found["summary"]["terminated_by"], "not_everything_checked");
    assert_eq!(
        found["not_checked"]["imports_to_no_file"],
        json!([{ "name": "src/u.js", "first_import": "src/main.js:2", "files": 1 }])
    );
    let notes = importers(&project, "src/u.js");
    assert!(notes.contains(expected), "{notes}");
}

#[test]
fn known_importers_dont_hide_the_open_ones() {
    let project = Project::new(&FILES);
    project.write(&[
        ("src/near.js", "import { f } from \"./u\";\nf();\n"),
        ("src/late.js", "export { f } from \"@/u\";\n"),
    ]);
    let found = impact(&project, "src/u.js");
    assert_eq!(found["answer"], "`src/u.js` has direct imports in 1 file.");
    let expected = "2 imports in 2 files, first `@/u` in `src/late.js:1`, lead to no file, and may mean `src/u.js`. So importers may be missing.";
    assert_eq!(found["note"], expected);
    assert!(importers(&project, "src/u.js").contains(expected));
}

#[test]
fn a_file_that_no_open_import_can_mean_is_sure() {
    let project = Project::new(&FILES);
    let found = impact(&project, "src/other.js");
    assert_eq!(
        found["answer"],
        "`src/other.js` has direct imports in 1 file. codemap knows of no missing one."
    );
    assert_eq!(found["summary"]["terminated_by"], "exhausted");
    assert_eq!(found["not_checked"], Value::Null);
    assert!(!importers(&project, "src/other.js").contains("may be missing"));
}
