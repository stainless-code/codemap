use std::path::Path;

use codemap_coverage::{Request, ingest};
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::read;
use crate::answer::{Answer, Failure};
use crate::checkout::{Call, Checkout};
use crate::index::to_write;

#[derive(Deserialize)]
struct Args {
    path: String,
    #[serde(default)]
    runtime: bool,
    #[serde(default)]
    strip_prefix: Option<String>,
}

pub(super) fn answer(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Args { path, runtime, strip_prefix } = read(args)?;
    let config = &call.config;
    let open = checkout.index.open_any(config, "ingest_coverage", call)?;
    let mut db = to_write(config)?;
    let request = Request {
        path: Path::new(&path),
        is_runtime: runtime,
        is_confined: true,
        strip_prefix: strip_prefix.as_deref(),
    };
    let summary =
        ingest(&mut db, &config.root, &request).map_err(|refusal| Failure::new(400, refusal.0))?;
    Ok(Answer::json(js::stringify(&summary)).with(open))
}
