//! Runs commands on small projects. What they have to print comes from the
//! TypeScript version, which gets the same cases in `src/command-cases.test.ts`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::fs;
use std::path::Path;

use project::{Answer, codemap};
use serde::Deserialize;

/// Each command has a file of cases there.
const CASES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/commands");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    #[serde(default)]
    project_folder: String,
    #[serde(default)]
    has_no_git: bool,
    steps: Vec<Step>,
}

#[derive(Deserialize)]
struct Step {
    #[serde(flatten)]
    change: project::Step,
    /// Makes a complete index.
    #[serde(default)]
    index: bool,
    #[serde(default)]
    runs: Vec<Run>,
}

#[derive(Deserialize)]
struct Run {
    args: Vec<String>,
    is: Answer,
}

#[test]
fn commands_print_the_same_as_in_the_typescript_version() {
    let mut wrong = Vec::new();
    for file in fs::read_dir(CASES).unwrap() {
        let text = fs::read_to_string(file.unwrap().path()).unwrap();
        for case in serde_json::from_str::<Vec<Case>>(&text).unwrap() {
            if cfg!(windows) && case.steps.iter().any(|step| !step.change.link.is_empty()) {
                continue;
            }
            check(&case, &mut wrong);
        }
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

fn check(case: &Case, wrong: &mut Vec<String>) {
    let (_folder, top) = project::make(!case.has_no_git);
    let root = top.join(&case.project_folder);
    for step in &case.steps {
        step.change.apply(&top);
        if step.index {
            assert_eq!(codemap(&root, &["--full"]).code, Some(0), "{}", case.name);
        }
        for Run { args, is: should } in &step.runs {
            let is = without_root(codemap(&root, args), &root);
            if is != *should {
                let args = args.join(" ");
                wrong.push(format!(
                    "{}: codemap {args}\n  is     {is:?}\n  should {should:?}",
                    case.name
                ));
            }
        }
    }
}

fn without_root(answer: Answer, root: &Path) -> Answer {
    let shown = |text: String| text.replace(root.to_str().unwrap(), "<root>");
    Answer { out: shown(answer.out), err: shown(answer.err), ..answer }
}
