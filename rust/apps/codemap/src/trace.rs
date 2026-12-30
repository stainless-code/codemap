//! `codemap trace`: the shortest way from one function to another.

use std::process::ExitCode;

use codemap_impact::{PathVia, TraceQuestion, trace};
use codemap_index::Need;
use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_recipes::Catalog;
use codemap_text::js;

use crate::Project;
use crate::args::whole_number;
use crate::open::{open_index, remember_run};
use crate::output::{fail, print};

const USAGE: &str = include_str!("help/trace.txt");

#[derive(Debug, Default)]
struct Request {
    from: Option<String>,
    to: Option<String>,
    max_depth: Option<u32>,
    via: Option<PathVia>,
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
    let (Some(from), Some(to)) = (&request.from, &request.to) else {
        return Err(refusal("--from and --to are required. Run codemap trace --help for usage."));
    };
    for (name, text) in [("from", from), ("to", to)] {
        if text.is_empty() {
            return Err(Refusal(format!("{name} must be a non-empty string")));
        }
    }
    let config = project.config(&Overrides::default())?;
    let need = Need { reader: "codemap trace", churn: false, no_update: false };
    let db = open_index(&config, &need)?;
    let Request { max_depth, via, budget_chars, .. } = *request;
    let question = TraceQuestion { from, to, max_depth, via, budget_chars };
    let found = trace(&db, &config, &Catalog::load(&project.state_dir()), &question)
        .map_err(|error| Refusal(error.to_string()))?;
    // It is the recipe `call-path` with more around it.
    drop(db);
    remember_run(&config, "call-path");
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
            "--from" => request.from = Some(value("a symbol name")?.to_owned()),
            "--to" => request.to = Some(value("a symbol name")?.to_owned()),
            "--max-depth" => {
                let expected = "a non-negative integer";
                let steps = value(expected)?;
                request.max_depth =
                    Some(whole_number(steps).ok_or_else(|| {
                        refusal(&format!("\"{arg} {steps}\" must be {expected}."))
                    })?);
            }
            "--via" => {
                request.via = Some(match left.next() {
                    Some("calls") => PathVia::Calls,
                    Some("dependencies") => PathVia::Dependencies,
                    Some("all") => PathVia::All,
                    _ => {
                        return Err(refusal("\"--via\" must be calls, dependencies, or all."));
                    }
                });
            }
            "--budget-chars" => {
                request.budget_chars =
                    Some(read_budget(arg, left.next()).map_err(|problem| refusal(&problem))?);
            }
            _ => {
                return Err(refusal(&format!(
                    "unknown option \"{arg}\". Run codemap trace --help for usage."
                )));
            }
        }
    }
    Ok(Some(request))
}

/// How many characters an answer may have.
pub(crate) fn read_budget(option: &str, value: Option<&str>) -> Result<u32, String> {
    let expected = "a positive integer";
    let value = value.ok_or_else(|| format!("\"{option}\" requires {expected}."))?;
    let number = whole_number(value).filter(|number| *number > 0);
    number.ok_or_else(|| format!("\"{option} {value}\" must be {expected}."))
}

fn refusal(problem: &str) -> Refusal {
    Refusal(format!("codemap trace: {problem}"))
}
