//! `affected`, `impact`, `trace` and `explore`: what hangs together with what

use codemap_impact::{
    Affected, AffectedProject, AffectedQuestion, Directions, ExploreQuestion, ImpactQuestion,
    PathVia, Problem, TestFilter, TraceQuestion, Via, affected, changed_paths, concerns_packages,
    explore, find_impact, nothing_affected, trace,
};
use codemap_index::{Need, count_files};
use codemap_project::paths;
use codemap_query::{RulesOfLists, files_changed_since};
use codemap_text::js;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Format, read, whole_number};
use crate::answer::{Answer, Failure, Notes, PLAIN};
use crate::checkout::{Call, Checkout};
use crate::index::Open;

fn open(checkout: &Checkout, reader: &str, call: &Call) -> Result<Open, Failure> {
    let need = Need { reader, churn: false, no_update: false };
    checkout.index.open(&call.config, &need, call)
}

fn in_project(call: &Call, path: Option<String>) -> Option<String> {
    let path = path.filter(|path| !path.is_empty())?;
    Some(paths::in_project(&call.config.root, &path))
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
    checkout: &Checkout,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    let args: ImpactArgs = read(args)?;
    let open = open(checkout, "codemap impact", call)?;
    let in_path = in_project(call, args.r#in);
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
        lists: Some(&RulesOfLists(&call.config)),
    };
    let impact = find_impact(&open.db, Some(&call.config), &question).map_err(failure)?;
    let answer = match args.format {
        Format::Json => Answer::json(js::stringify(&impact)),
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
    checkout: &Checkout,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    let TraceArgs { from, to, max_depth, via, budget_chars } = read(args)?;
    let open = open(checkout, "codemap trace", call)?;
    let question = TraceQuestion { from: &from, to: &to, max_depth, via, budget_chars };
    let found = trace(&open.db, &call.config, &checkout.catalog(), &question).map_err(failure)?;
    // It is the recipe `call-path` with more around it.
    Checkout::remember_run(&call.config, "call-path");
    Ok(Answer::json(js::stringify(&found)).with(open))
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
    checkout: &Checkout,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    let ExploreArgs { names, r#in, depth, kind, budget_chars } = read(args)?;
    let open = open(checkout, "codemap explore", call)?;
    let in_path = in_project(call, r#in);
    let question = ExploreQuestion {
        names: &names,
        in_path: in_path.as_deref(),
        depth,
        kind: kind.as_deref(),
        budget_chars,
    };
    let found = explore(&open.db, &call.config, &question).map_err(failure)?;
    Ok(Answer::json(js::stringify(&found)).with(open))
}

#[derive(Deserialize)]
struct AffectedArgs {
    paths: Option<Vec<String>>,
    #[serde(default)]
    packages: Vec<String>,
    changed_since: Option<String>,
    test_glob: Option<String>,
    #[serde(default, deserialize_with = "whole_number")]
    max_depth: Option<u32>,
    #[serde(default)]
    test_glob_only: bool,
    #[serde(default)]
    with_types: bool,
}

pub(super) fn answer_affected(
    checkout: &Checkout,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    let AffectedArgs {
        paths,
        packages,
        changed_since,
        test_glob,
        max_depth,
        test_glob_only,
        with_types,
    } = read(args)?;
    let config = &call.config;
    let are_typed = paths.is_some();
    let since = if are_typed { None } else { changed_since.as_deref() };
    let written = match paths {
        Some(paths) => paths,
        None if changed_since.is_none() && !packages.is_empty() => Vec::new(),
        None => files_changed_since(changed_since.as_deref().unwrap_or("HEAD"), config)
            .map_err(|reason| {
                Failure::new(400, reason.replace("--changed-since", "changed_since"))
            })?
            .into_iter()
            .collect(),
    };
    let changed = changed_paths(&config.root, written);
    if changed.is_empty() && packages.is_empty() {
        let files = count_files(&config.database);
        return Ok(answer_of_affected(nothing_affected(&config.root, &config.test_reads, files)));
    }
    let open = if !config.auto_index && !config.database.exists() {
        return Err(Failure::new(
            400,
            format!(
                "codemap affected: no index to read at {}, and automatic indexing (autoIndex) is off, so this run cannot build one. Run `codemap --full` to build the index, then retry.",
                config.database.display()
            ),
        ));
    } else {
        let need = Need { reader: "codemap affected", churn: false, no_update: false };
        if !packages.is_empty() || concerns_packages(&changed) {
            checkout.index.open(config, &need, call)?
        } else {
            checkout.index.open_imports(config, &need, call)?
        }
    };
    let project = AffectedProject {
        root: &config.root,
        modules: &codemap_index::modules(config),
        test_reads: &config.test_reads,
    };
    let filter = TestFilter { glob: test_glob.as_deref(), is_glob_only: test_glob_only };
    let question = AffectedQuestion {
        changed: &changed,
        packages: &packages,
        are_typed,
        filter,
        since,
        max_depth,
        with_types,
    };
    let found = affected(&open.db, &project, &question).map_err(failure)?;
    Ok(answer_of_affected(found).with(open))
}

fn answer_of_affected(found: Affected) -> Answer {
    let notes = Notes {
        actions: (!found.actions.is_empty()).then(|| json!(found.actions)),
        left_out: None,
        affected_summary: Some(json!(found.summary)),
        intro: Some(found.answer),
        graph_warning: found.warning,
        warning: found.general_warning,
        worktree: None,
    };
    Answer { notes, ..Answer::json(js::stringify(&found.matches)) }
}
