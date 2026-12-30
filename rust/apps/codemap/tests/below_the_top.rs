//! A project in a folder of its repository. GitHub and GitLab look for a file
//! from the top of the repository, everybody else from the project.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::path::Path;

use project::codemap;
use serde_json::{Value, json};

const FOLDER: &str = "packages/my app";
const RECIPE: [&str; 3] = ["query", "--recipe", "find-console-calls"];

fn step(folder: &str) -> project::Step {
    let config = json!({ "gates": [{
        "name": "no logs", "recipe": "find-console-calls", "max": 0, "level": "error"
    }] });
    let write = json!({
        format!("{folder}/src/a.ts"): "console.log(1);\n",
        format!("{folder}/.codemap/config.json"): config.to_string(),
    });
    serde_json::from_value(json!({ "write": write })).unwrap()
}

fn uri(sarif: &str) -> String {
    let report: Value = serde_json::from_str(sarif).unwrap();
    let place = &report["runs"][0]["results"][0]["locations"][0]["physicalLocation"];
    place["artifactLocation"]["uri"].as_str().unwrap().to_owned()
}

fn ask(root: &Path, args: &[&str]) -> String {
    codemap(root, args).out
}

#[test]
fn reports_for_a_forge_name_files_from_the_top() {
    let (_folder, top) = project::make(true);
    step(FOLDER).apply(&top);
    let root = top.join(FOLDER);
    let formatted = |format| ask(&root, &[&RECIPE[..], &["--format", format]].concat());

    assert_eq!(uri(&formatted("sarif")), "packages/my%20app/src/a.ts");
    assert_eq!(uri(&ask(&root, &["gate", "--format", "sarif"])), "packages/my%20app/src/a.ts");
    let line = "file=packages/my app/src/a.ts,line=1::";
    assert!(formatted("annotations").contains(line));
    assert!(ask(&root, &["gate", "--format", "annotations"]).contains(line));
    let quality: Value = serde_json::from_str(&formatted("codeclimate")).unwrap();
    assert_eq!(quality[0]["location"]["path"], "packages/my app/src/a.ts");

    let rows: Value = serde_json::from_str(&formatted("json")).unwrap();
    assert_eq!(rows[0]["file_path"], "src/a.ts");
    let gates: Value = serde_json::from_str(&ask(&root, &["gate", "--json"])).unwrap();
    assert_eq!(gates["gates"][0]["rows"][0]["file_path"], "src/a.ts");
}

#[test]
fn without_a_repository_the_project_is_the_top() {
    let (_folder, top) = project::make(false);
    step("app").apply(&top);
    let sarif = ask(&top.join("app"), &[&RECIPE[..], &["--format", "sarif"]].concat());
    assert_eq!(uri(&sarif), "src/a.ts");
}
