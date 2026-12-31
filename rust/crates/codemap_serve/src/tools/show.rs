use codemap_index::Need;
use codemap_search::show::{Asked, Lookup};
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::read;
use crate::answer::{Answer, Failure};
use crate::checkout::{Call, Checkout};

#[derive(Deserialize)]
struct Args {
    name: Option<String>,
    kind: Option<String>,
    r#in: Option<String>,
    query: Option<String>,
    #[serde(default)]
    source: bool,
}

pub(super) fn answer(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Args { name, kind, r#in, query, source } = read(args)?;
    let root = &call.config.root;
    let lookup = Lookup::new(Asked { name, query, kind, in_path: r#in }, root)
        .map_err(|problem| Failure::new(400, problem.to_string()))?;
    let need = Need { reader: "codemap show", churn: false, no_update: false };
    let open = checkout.index.open_part(
        &call.config,
        &need,
        &|| lookup.choose_files(&call.config),
        call,
    )?;
    let broken = |error| Failure::of_index(&error);
    let mut found = lookup.answer(&open.db).map_err(broken)?;
    if source {
        found.add_sources(&open.db, root).map_err(broken)?;
    }
    found.explain(&lookup, &call.config, &open.db, &|| open.files.get(&call.config));
    Ok(Answer::json(js::stringify(&found)).with(open))
}
