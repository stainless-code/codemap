use codemap_impact::{Directions, ImpactQuestion, Problem, Via, find_impact};
use codemap_index::Need;
use codemap_project::paths;
use serde::Deserialize;
use serde_json::Value;

use super::{Format, read};
use crate::answer::{Answer, Failure, to_json};
use crate::server::{Call, Server};

#[derive(Deserialize)]
struct Args {
    target: String,
    #[serde(default)]
    direction: Directions,
    #[serde(default)]
    via: Via,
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

pub(super) fn answer(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let args: Args = read(args)?;
    let config = &server.project.config;
    let need = Need { reader: "codemap impact", churn: false, no_update: false };
    let open = server.index.open(config, &need, call)?;
    let in_path = args.r#in.map(|path| paths::in_project(&config.root, &path));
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
    let impact = find_impact(&open.db, Some(config), &question).map_err(|error| {
        let status = if matches!(error, Problem::Refused(_)) { 400 } else { 500 };
        Failure::new(status, error.to_string())
    })?;
    Ok(match args.format {
        Format::Json => Answer::json(to_json(&impact)),
        Format::Text => Answer::text(impact.to_string()),
    }
    .with(open))
}
