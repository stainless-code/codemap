//! `impact`, `trace` and `explore`: what hangs together with what

use codemap_impact::{
    Directions, ExploreQuestion, ImpactQuestion, PathVia, Problem, TraceQuestion, Via, explore,
    find_impact, trace,
};
use codemap_index::Need;
use codemap_project::paths;
use serde::Deserialize;
use serde_json::Value;

use super::{Format, read, whole_number};
use crate::answer::{Answer, Failure, PLAIN, to_json};
use crate::index::Open;
use crate::server::{Call, Server};

fn open(server: &'static Server, reader: &str, call: &Call) -> Result<Open, Failure> {
    let need = Need { reader, churn: false, no_update: false };
    server.index.open(&server.project.config, &need, call)
}

fn in_project(server: &Server, path: Option<String>) -> Option<String> {
    let path = path.filter(|path| !path.is_empty())?;
    Some(paths::in_project(&server.project.config.root, &path))
}

#[expect(clippy::needless_pass_by_value, reason = "it stands in `map_err`")]
fn failure(problem: Problem) -> Failure {
    let status = if matches!(problem, Problem::Refused(_)) { 400 } else { 500 };
    Failure::new(status, problem.to_string())
}

#[derive(Deserialize)]
struct ImpactArgs {
    target: String,
    #[serde(default)]
    direction: Directions,
    #[serde(default)]
    via: Via,
    #[serde(default, deserialize_with = "whole_number")]
    depth: Option<u32>,
    limit: Option<usize>,
    r#in: Option<String>,
    #[serde(default)]
    skip_via_base: bool,
    #[serde(default)]
    summary: bool,
    #[serde(default)]
    format: Format,
}

pub(super) fn answer_impact(
    server: &'static Server,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    let args: ImpactArgs = read(args)?;
    let open = open(server, "codemap impact", call)?;
    let in_path = in_project(server, args.r#in);
    let question = ImpactQuestion {
        target: &args.target,
        in_path: in_path.as_deref(),
        direction: args.direction,
        via: args.via,
        depth: args.depth,
        limit: args.limit,
        skip_via_base: args.skip_via_base,
        is_summary: args.summary,
        index_warning: open.news().and_then(|freshness| freshness.warning.as_deref()),
    };
    let impact = find_impact(&open.db, Some(&server.project.config), &question).map_err(failure)?;
    let answer = match args.format {
        Format::Json => Answer::json(to_json(&impact)),
        Format::Text => Answer::text(impact.to_string(), PLAIN),
    };
    Ok(answer.with(open))
}

#[derive(Deserialize)]
struct TraceArgs {
    from: String,
    to: String,
    #[serde(default, deserialize_with = "whole_number")]
    max_depth: Option<u32>,
    via: Option<PathVia>,
    #[serde(default, deserialize_with = "whole_number")]
    budget_chars: Option<u32>,
}

pub(super) fn answer_trace(
    server: &'static Server,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    let TraceArgs { from, to, max_depth, via, budget_chars } = read(args)?;
    let open = open(server, "codemap trace", call)?;
    let question = TraceQuestion { from: &from, to: &to, max_depth, via, budget_chars };
    let found = trace(&open.db, &server.project.config, &question).map_err(failure)?;
    // It is the recipe `call-path` with more around it.
    server.remember_run("call-path");
    Ok(Answer::json(to_json(&found)).with(open))
}

#[derive(Deserialize)]
struct ExploreArgs {
    names: Vec<String>,
    r#in: Option<String>,
    #[serde(default, deserialize_with = "whole_number")]
    depth: Option<u32>,
    kind: Option<String>,
    #[serde(default, deserialize_with = "whole_number")]
    budget_chars: Option<u32>,
}

pub(super) fn answer_explore(
    server: &'static Server,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    let ExploreArgs { names, r#in, depth, kind, budget_chars } = read(args)?;
    let open = open(server, "codemap explore", call)?;
    let in_path = in_project(server, r#in);
    let question = ExploreQuestion {
        names: &names,
        in_path: in_path.as_deref(),
        depth,
        kind: kind.as_deref(),
        budget_chars,
    };
    let found = explore(&open.db, &server.project.config, &question).map_err(failure)?;
    Ok(Answer::json(to_json(&found)).with(open))
}
