use codemap_index::Need;
use codemap_project::VERSION;
use codemap_search::context::{self, Request, Setting};
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::read;
use crate::answer::{Answer, Body, Failure};
use crate::checkout::{Call, Checkout};

#[derive(Deserialize)]
struct Args {
    #[serde(default)]
    compact: bool,
    intent: Option<String>,
    #[serde(default)]
    include_snippets: bool,
    include_codebase_map: Option<bool>,
}

pub(super) fn answer(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Args { compact, intent, include_snippets, include_codebase_map } = read(args)?;
    let intent = intent.map(|intent| js::trim(&intent).to_owned());
    let request = Request {
        is_compact: compact,
        intent: intent.filter(|intent| !intent.is_empty()),
        has_snippets: include_snippets,
        has_map: include_codebase_map != Some(false),
    };
    // It counts the rows of `file_churn`.
    let need = Need { reader: "codemap context", churn: true, no_update: false };
    let open = checkout.index.open(&call.config, &need, call)?;
    let setting = Setting {
        config: &call.config,
        version: VERSION,
        recipes: &checkout.catalog().all(),
        freshness: Some(open.freshness.clone()),
    };
    let found =
        context::answer(&open.db, setting, &request).map_err(|error| Failure::of_index(&error))?;
    let body = Body::Whole(js::stringify(&found));
    Ok(Answer { body, ..Answer::json(String::new()).with(open) })
}
