//! Runs commands on small projects. What they have to print comes from the
//! TypeScript version, which gets the same cases in `src/command-cases.test.ts`.
//! `better` names what differs on purpose; the rest has to be the same.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;
mod shown;

use std::fs;
use std::path::Path;
use std::thread;

use codemap_types::Checker;
use project::{Answer, codemap};
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use shown::without_folders;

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
    /// Parts of the output that are better here on purpose.
    #[serde(default)]
    better: Vec<Better>,
    /// A message that only this version has.
    #[serde(default)]
    also_says: Option<String>,
}

#[derive(Deserialize)]
struct Better {
    before: String,
    after: String,
}

impl Run {
    fn expected_out(&self) -> String {
        self.better.iter().fold(self.is.out.clone(), |out, Better { before, after }| {
            assert!(out.contains(before), "{:?}: nothing says {before}", self.args);
            out.replace(before, after)
        })
    }

    /// Its own message can stand between the others.
    fn expected_err(&self, err: &str) -> String {
        let Some(line) = &self.also_says else { return self.is.err.clone() };
        let others = err.replacen(&format!("{line}\n"), "", 1);
        if others.len() < err.len() && others == self.is.err {
            err.to_owned()
        } else {
            format!("{line}\n{}", self.is.err)
        }
    }
}

#[test]
fn commands_print_the_same_as_in_the_typescript_version() {
    let files = fs::read_dir(CASES).unwrap().map(|file| file.unwrap().path());
    let wrong: Vec<String> = thread::scope(|scope| {
        let checks: Vec<_> = files.map(|file| scope.spawn(move || check_file(&file))).collect();
        checks.into_iter().flat_map(|check| check.join().unwrap()).collect()
    });
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

fn check_file(file: &Path) -> Vec<String> {
    let types = Checker::default();
    let mut wrong = Vec::new();
    let text = fs::read_to_string(file).unwrap();
    for case in serde_json::from_str::<Vec<Case>>(&text).unwrap() {
        check(&case, &types, &mut wrong);
    }
    wrong
}

/// What the published types say about an answer, if it is JSON.
fn problems_with_the_types(types: &Checker, args: &[&str], out: &str) -> Vec<String> {
    // SARIF, Code Climate and the others are forms of somebody else.
    let mut formats = args.iter().zip(args.iter().skip(1)).filter_map(|(option, value)| {
        option.strip_prefix("--format=").or_else(|| (*option == "--format").then_some(*value))
    });
    if args.contains(&"--ci") || formats.any(|format| format != "json") {
        return Vec::new();
    }
    let (Some(command), Ok(answer)) = (types.command_of(args), serde_json::from_str::<Value>(out))
    else {
        return Vec::new();
    };
    if answer.is_number() {
        Vec::new()
    } else if answer.get("error").is_some() {
        types.problems_of_part("ErrorAnswer", &answer)
    } else {
        types.problems(command, &answer)
    }
}

fn check(case: &Case, types: &Checker, wrong: &mut Vec<String>) {
    let (_folder, top) = project::make(!case.has_no_git);
    let root = match &*case.project_folder {
        "" => top.clone(),
        folder => top.join(folder),
    };
    for step in &case.steps {
        step.change.apply(&top);
        if step.index {
            assert_eq!(codemap(&root, &["--full"]).code, Some(0), "{}", case.name);
        }
        for run in &step.runs {
            let Run { args, is: should, .. } = run;
            let is = as_shown(codemap(&root, args), &root, &top);
            let command = args.join(" ");
            let words: Vec<&str> = args.iter().map(String::as_str).collect();
            let problems = problems_with_the_types(types, &words, &is.out);
            wrong.extend(problems.iter().map(|problem| format!("codemap {command}: {problem}")));
            for (part, is, should) in [
                ("code", &format!("{:?}", is.code), &format!("{:?}", should.code)),
                ("out", &is.out, &run.expected_out()),
                ("err", &is.err, &run.expected_err(&is.err)),
            ] {
                if is != should {
                    let (is, should) = first_difference(is, should);
                    wrong.push(format!(
                        "{}: codemap {command}: {part}\n  is     {is:?}\n  should {should:?}",
                        case.name
                    ));
                }
            }
        }
    }
}

/// The first lines that differ, with what follows.
fn first_difference<'a>(is: &'a str, should: &'a str) -> (&'a str, &'a str) {
    const SHOWN: usize = 300;
    let pairs = is.char_indices().zip(should.chars());
    let same = pairs.take_while(|((_, a), b)| a == b).map(|((at, a), _)| at + a.len_utf8());
    let same = same.last().unwrap_or(0);
    let start = is[..same].rfind(['\n', ',']).map_or(0, |at| at + 1);
    let shown = |text: &'a str| {
        let end = (start..text.len()).find(|&at| at >= start + SHOWN && text.is_char_boundary(at));
        &text[start..end.unwrap_or(text.len())]
    };
    (shown(is), shown(should))
}

/// Without the folders, the version and the times.
fn as_shown(answer: Answer, root: &Path, top: &Path) -> Answer {
    let version = format!("\"{}\"", env!("CARGO_PKG_VERSION"));
    let time = Regex::new(r" in \d+ms\b").unwrap();
    let saved = Regex::new(r#""created_at":\d+"#).unwrap();
    let shown = |text: String| {
        let text = without_folders(&text, &[(root, "<root>"), (top, "<top>")]);
        let text = text.replace(&version, "\"<version>\"");
        let text = time.replace_all(&text, " in <time>");
        saved.replace_all(&text, r#""created_at":0"#).into_owned()
    };
    Answer { out: shown(answer.out), err: shown(answer.err), ..answer }
}
