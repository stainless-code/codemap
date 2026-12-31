//! `codemap impact <target>`: who calls or uses something, and what it calls.

use std::process::ExitCode;

use codemap_impact::{Directions, Impact, ImpactQuestion, Via, find_impact};
use codemap_index::{Freshness, Need, Opened};
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths, paths};
use codemap_query::RulesOfLists;
use codemap_text::js;

use crate::Project;
use crate::args::whole_number;
use crate::open::find_index;
use crate::output::{fail, note, print};

const USAGE: &str = include_str!("help/impact.txt");

#[derive(Debug, Default)]
struct Request {
    target: String,
    in_path: Option<String>,
    direction: Directions,
    via: Via,
    depth: Option<u32>,
    limit: Option<usize>,
    skip_via_base: bool,
    is_summary: bool,
    is_json: bool,
}

pub(crate) fn run(project: &Project) -> ExitCode {
    let request = match read_request(&project.args.rest[1..]) {
        Ok(Some(request)) => request,
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Err(refusal) => {
            note(refusal);
            return ExitCode::FAILURE;
        }
    };
    match answer(project, &request) {
        Ok(impact) if request.is_json => print(js::stringify(&impact)),
        Ok(impact) => print(impact),
        Err(refusal) => return fail(refusal, request.is_json),
    }
    ExitCode::SUCCESS
}

fn answer(project: &Project, request: &Request) -> Result<Impact, Refusal> {
    let config = project.config(&Overrides::default())?;
    let need = Need { reader: "codemap impact", churn: false, no_update: false };
    let Opened { db, mut freshness } = find_index(&config, &need)?;
    let warning = freshness.as_mut().and_then(|freshness| {
        // As text, the answer itself says that the index may be outdated.
        if request.is_json { freshness.warning.clone() } else { freshness.warning.take() }
    });
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    let typed = TypedPaths::new(&project.root);
    let in_path = request.in_path.as_ref();
    let in_path = in_path.map(|path| paths::in_project(&config.root, &typed.in_project(path)));
    let question = ImpactQuestion {
        target: &typed.in_project_if_file(&request.target),
        in_path: in_path.as_deref(),
        direction: request.direction,
        via: request.via,
        depth: request.depth,
        limit: request.limit,
        skip_via_base: request.skip_via_base,
        is_summary: request.is_summary,
        index_warning: warning.as_deref(),
        lists: Some(&RulesOfLists(&config)),
    };
    find_impact(&db, Some(&config), &question).map_err(|error| Refusal(error.to_string()))
}

/// Nothing if someone asks for help.
fn read_request(rest: &[String]) -> Result<Option<Request>, Refusal> {
    let mut request = Request::default();
    let mut target = None;
    let mut left = rest.iter().map(String::as_str);
    while let Some(arg) = left.next() {
        let mut value = |expected: &str| {
            let value = left.next().filter(|value| !value.starts_with('-'));
            value.ok_or_else(|| refusal(&format!("\"{arg}\" requires {expected}.")))
        };
        match arg {
            "--help" | "-h" => return Ok(None),
            "--json" => request.is_json = true,
            "--summary" => request.is_summary = true,
            "--skip-via-base" => request.skip_via_base = true,
            "--direction" => {
                request.direction = match value("a value (up|down|both)")? {
                    "up" => Directions::Up,
                    "down" => Directions::Down,
                    "both" => Directions::Both,
                    other => {
                        return Err(unknown_value(arg, other, "up | down | both"));
                    }
                };
            }
            "--via" => {
                request.via = match value("a value (dependencies|calls|imports|all)")? {
                    "dependencies" => Via::Dependencies,
                    "calls" => Via::Calls,
                    "imports" => Via::Imports,
                    "all" => Via::All,
                    other => {
                        let expected = "dependencies | calls | imports | all";
                        return Err(unknown_value(arg, other, expected));
                    }
                };
            }
            "--in" => {
                let path = value("a path prefix or file path").ok();
                let path = path
                    .filter(|path| !path.is_empty())
                    .ok_or_else(|| refusal("\"--in\" requires a path prefix or file path."))?;
                request.in_path = Some(path.to_owned());
            }
            "--depth" => {
                let expected = "a non-negative integer";
                let steps = number(arg, left.next(), expected, " (0 = unbounded)")?;
                request.depth = Some(steps);
            }
            "--limit" => {
                let expected = "a positive integer";
                let rows = number(arg, left.next(), expected, "")?;
                if rows == 0 {
                    return Err(refusal("\"--limit 0\" must be a positive integer."));
                }
                request.limit = Some(rows as usize);
            }
            arg if arg.starts_with('-') => {
                return Err(refusal(&format!(
                    "unknown option \"{arg}\". Run `codemap impact --help` for usage."
                )));
            }
            arg if target.is_some() => {
                return Err(refusal(&format!(
                    "unexpected extra argument \"{arg}\". Pass exactly one target (symbol name or file path)."
                )));
            }
            arg => target = Some(arg.to_owned()),
        }
    }
    request.target = target
        .ok_or_else(|| refusal("missing <target>. Run `codemap impact --help` for usage."))?;
    Ok(Some(request))
}

fn refusal(problem: &str) -> Refusal {
    Refusal(format!("codemap impact: {problem}"))
}

fn unknown_value(option: &str, value: &str, expected: &str) -> Refusal {
    refusal(&format!("unknown {option} \"{value}\". Expected: {expected}."))
}

fn number(option: &str, value: Option<&str>, expected: &str, hint: &str) -> Result<u32, Refusal> {
    let value =
        value.ok_or_else(|| refusal(&format!("\"{option}\" requires {expected}{hint}.")))?;
    whole_number(value).ok_or_else(|| refusal(&format!("\"{option} {value}\" must be {expected}.")))
}
