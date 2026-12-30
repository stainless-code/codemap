//! What people reported to other tools, as small projects with a question to
//! each. `rust/tasks/lessons.md` says where each one comes from.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::fmt::Write;
use std::fs;
use std::path::Path;

use project::codemap;
use rayon::prelude::*;
use serde::Deserialize;
use serde_json::{Map, Value};

const CASES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/lessons");

#[derive(Deserialize)]
struct Case {
    name: String,
    #[serde(flatten)]
    change: project::Step,
    /// The project, if it isn't the whole repository.
    #[serde(default)]
    root: String,
    /// Windows has no files with such a name.
    #[serde(default)]
    not_on_windows: bool,
    asks: Vec<Ask>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ask {
    recipe: String,
    #[serde(default)]
    params: String,
    /// Which columns of each row stand in `is`.
    columns: Vec<String>,
    is: Vec<String>,
    /// A part of the message beside the answer. Without it, nothing may call
    /// the answer unsafe.
    #[serde(default)]
    says: Option<String>,
}

#[test]
fn reports_to_other_tools_are_no_news_here() {
    let files = fs::read_dir(CASES).unwrap().map(|file| file.unwrap().path());
    let cases: Vec<Case> = files
        .flat_map(|file| {
            serde_json::from_str::<Vec<Case>>(&fs::read_to_string(file).unwrap()).unwrap()
        })
        .filter(|case| !(cfg!(windows) && case.not_on_windows))
        .collect();
    let wrong: Vec<String> = cases.par_iter().flat_map_iter(check).collect();
    assert!(!cases.is_empty() && wrong.is_empty(), "{}", wrong.join("\n"));
}

fn check(case: &Case) -> Vec<String> {
    let (_folder, top) = project::make(true);
    case.change.apply(&top);
    let root = if case.root.is_empty() { top } else { top.join(&case.root) };
    let index = codemap(&root, &["--full"]);
    assert_eq!(index.code, Some(0), "{}: {}", case.name, index.err);
    case.asks
        .iter()
        .filter_map(|ask| Some(format!("{}: {}", case.name, ask.fault(&root)?)))
        .collect()
}

impl Ask {
    fn fault(&self, root: &Path) -> Option<String> {
        let mut args = vec!["query", "--json", "--recipe", &self.recipe];
        if !self.params.is_empty() {
            args.extend(["--params", &self.params]);
        }
        let answer = codemap(root, &args);
        let rows: Vec<Map<String, Value>> = serde_json::from_str(&answer.out).unwrap_or_default();
        let mut found: Vec<String> = rows.iter().map(|row| self.shown(row)).collect();
        found.sort_unstable();
        let says_it = match &self.says {
            Some(part) => answer.err.contains(part),
            None => !answer.err.contains("unsafe"),
        };
        let is_right = answer.code == Some(0) && found == self.is && says_it;
        (!is_right).then(|| {
            let mut fault = format!("{} {}\n", self.recipe, self.params);
            write!(
                fault,
                "  found    {found:?}\n  expected {:?}\n  said     {}",
                self.is, answer.err
            )
            .unwrap();
            fault
        })
    }

    fn shown(&self, row: &Map<String, Value>) -> String {
        let texts = self.columns.iter().map(|column| match &row[column] {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        });
        texts.collect::<Vec<_>>().join(" ")
    }
}
