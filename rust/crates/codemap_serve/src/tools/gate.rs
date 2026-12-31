use codemap_changes::gate::{Format, Limits, run_gates};
use codemap_index::{Freshness, Need, has_index};
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::search::MOST_HITS;
use super::{Opened, read};
use crate::answer::{Answer, Failure, PLAIN, SARIF};
use crate::checkout::{Call, Checkout};
use crate::index::Open;
use crate::log;

#[derive(Deserialize)]
struct Args {
    base: Option<String>,
    #[serde(default)]
    format: Wanted,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Wanted {
    #[default]
    Json,
    Sarif,
    Annotations,
    Markdown,
}

pub(super) fn answer(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Args { base, format } = read(args)?;
    let config = &call.config;
    let mut limits = match &base {
        None => Limits::of_project(config),
        Some(name) => {
            let location = checkout.settings.place.location(call.trusts_base);
            let limits = Limits::of_base(location, name, &mut |line| log(line))?;
            limits.check_loaded(config, name)?;
            limits
        }
    };
    if let Some(base) = limits.base_index(config) {
        checkout.index.prepare_base(&base, call)?;
    }
    limits.search_bounds = Some(call.stop.bounds(MOST_HITS));
    let mut opened = Opened::default();
    let open = || opened.take(open(checkout, limits.need_churn(), call));
    let found = run_gates(&limits, config, open, &mut |line| log(line));
    let result = opened.found(found)?;
    // The result says everything else, so there is nothing to add if all is well.
    opened.freshness.take_if(|(_, has_news)| !*has_news);
    Ok(opened.describe(match format {
        Wanted::Json => Answer::json(js::stringify(&result)),
        Wanted::Sarif => Answer::text(result.to_format(Format::Sarif, &config.root), SARIF),
        Wanted::Annotations => {
            Answer::text(result.to_format(Format::Annotations, &config.root), PLAIN)
        }
        Wanted::Markdown => Answer::text(result.to_format(Format::Markdown, &config.root), PLAIN),
    }))
}

fn open(checkout: &Checkout, churn: bool, call: &Call) -> Result<Open, Failure> {
    let config = &call.config;
    if !config.auto_index && !has_index(&config.database) {
        let database = config.database.display();
        return Err(Failure::new(
            400,
            format!(
                "codemap gate: no index at {database}; run `codemap --full` or set `autoIndex: true` in config."
            ),
        ));
    }
    let need = Need { reader: "codemap gate", churn, no_update: false };
    let mut open = checkout.index.open(config, &need, call)?;
    if !config.auto_index {
        open.freshness = Freshness::check(&open.db, config, churn, "gate results")
            .map_err(|error| Failure::of_index(&error))?;
    }
    open.has_news = open.freshness.auto_indexed.is_some() || open.freshness.warning.is_some();
    Ok(open)
}
