use codemap_answers::sql;
use codemap_query::verify::{Citations, Surface, is_signal_id, verify};
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::query::open;
use super::read;
use super::search::MOST_HITS;
use crate::answer::{Answer, Failure};
use crate::checkout::{Call, Checkout};

const NOTHING_TO_CHECK: &str =
    "codemap verify: nothing to check. Pass `cite` and/or `text` to check.";
const NOTHING_CITED: &str = "codemap verify: no citation tokens found. Pass `cite`, or cite findings in `text` with their `sig_` id.";

#[derive(Deserialize)]
struct Args {
    surface: Value,
    #[serde(default)]
    cite: Vec<String>,
    text: Option<String>,
}

pub(super) fn answer(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let refuse = |reason: String| Failure::new(400, reason);
    let args: Args = read(args)?;
    let citations = args.citations().map_err(refuse)?;
    let surface = Surface::read(&args.surface, "decision surface").map_err(refuse)?;
    let open = open(checkout, sql::reads_churn(&surface.sql), call)?;
    let bounds = call.stop.bounds(MOST_HITS);
    let (catalog, config) = (checkout.catalog(), &call.config);
    let report = verify(&surface, "", citations, &catalog, &open.db, config, Some(&bounds))
        .map_err(refuse)?;
    Ok(Answer::json(js::stringify(&report)).with(open))
}

impl Args {
    fn citations(&self) -> Result<Citations, String> {
        let Self { cite, text, .. } = self;
        if cite.is_empty() && text.is_none() {
            return Err(NOTHING_TO_CHECK.to_owned());
        }
        if let Some(cite) = cite.iter().find(|cite| !is_signal_id(cite)) {
            return Err(format!(
                "codemap verify: cite \"{cite}\" is not a signal_id. Cite the `sig_` id exactly as the surface records it."
            ));
        }
        let mut citations = Citations::default();
        for cite in cite {
            citations.add(cite, "cite");
        }
        if let Some(text) = text {
            citations.scan(text, "text");
        }
        if citations.is_empty() { Err(NOTHING_CITED.to_owned()) } else { Ok(citations) }
    }
}
