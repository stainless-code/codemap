//! `codemap explore`: symbols with their code and what is around them.

use std::process::ExitCode;

use codemap_impact::{ExploreQuestion, explore};
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths, paths};
use codemap_text::js;

use crate::Project;
use crate::args::whole_number;
use crate::open::open_index;
use crate::output::{fail, print};
use crate::trace::read_budget;

const USAGE: &str = include_str!("help/explore.txt");

#[derive(Debug, Default)]
struct Request {
    names: Vec<String>,
    in_path: Option<String>,
    depth: Option<u32>,
    kind: Option<String>,
    budget_chars: Option<u32>,
    is_compact: bool,
}

pub(crate) fn run(project: &Project) -> ExitCode {
    let answer = match read_request(&project.args.rest[1..]) {
        Ok(Some(request)) => answer(project, &request),
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Err(refusal) => Err(refusal),
    };
    match answer {
        Ok(text) => print(text),
        Err(refusal) => return fail(refusal, true),
    }
    ExitCode::SUCCESS
}

fn answer(project: &Project, request: &Request) -> Result<String, Refusal> {
    let config = project.config(&Overrides::default())?;
    let need = Need { reader: "codemap explore", churn: false, no_update: false };
    let db = open_index(&config, &need)?;
    let typed = TypedPaths::new(&project.root);
    let in_path = request.in_path.as_ref().filter(|path| !path.is_empty());
    let in_path = in_path.map(|path| paths::in_project(&config.root, &typed.in_project(path)));
    let question = ExploreQuestion {
        names: &request.names,
        in_path: in_path.as_deref(),
        depth: request.depth,
        kind: request.kind.as_deref(),
        budget_chars: request.budget_chars,
    };
    let found = explore(&db, &config, &question).map_err(|error| Refusal(error.to_string()))?;
    Ok(if request.is_compact { js::stringify(&found) } else { js::stringify_pretty(&found) })
}

/// Nothing if someone asks for help.
fn read_request(rest: &[String]) -> Result<Option<Request>, Refusal> {
    let mut request = Request::default();
    let mut left = rest.iter().map(String::as_str);
    while let Some(arg) = left.next() {
        let mut value = |expected: &str| {
            let value = left.next().filter(|value| !value.starts_with("--"));
            value.ok_or_else(|| refusal(&format!("\"{arg}\" requires {expected}.")))
        };
        match arg {
            "--help" | "-h" => return Ok(None),
            "--compact" => request.is_compact = true,
            "--in" => request.in_path = Some(value("a path")?.to_owned()),
            "--kind" => request.kind = Some(value("a value")?.to_owned()),
            "--depth" => {
                let expected = "a non-negative integer";
                let steps = value(expected)?;
                request.depth =
                    Some(whole_number(steps).ok_or_else(|| {
                        refusal(&format!("\"{arg} {steps}\" must be {expected}."))
                    })?);
            }
            "--budget-chars" => {
                request.budget_chars =
                    Some(read_budget(arg, left.next()).map_err(|problem| refusal(&problem))?);
            }
            arg if arg.starts_with('-') => {
                return Err(refusal(&format!(
                    "unknown option \"{arg}\". Run codemap explore --help for usage."
                )));
            }
            name => request.names.push(name.to_owned()),
        }
    }
    if request.names.is_empty() {
        return Err(refusal(
            "pass at least one symbol name. Run codemap explore --help for usage.",
        ));
    }
    Ok(Some(request))
}

fn refusal(problem: &str) -> Refusal {
    Refusal(format!("codemap explore: {problem}"))
}
