use codemap_search::text::{Limit, Most, Request, Section, Style, open_index, search, to_text};
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::{Format, read};
use crate::answer::{Answer, Failure, PLAIN};
use crate::checkout::Call;

/// `limit: -1` has an end here, because an agent has to read the answer.
const MOST: Most = Most { lines: 10_000, units: None };
/// For the table `hits`
pub(super) const MOST_HITS: Most = Most { lines: 200_000, units: Some(30_000_000) };

#[derive(Deserialize)]
struct Args {
    texts: Vec<String>,
    #[serde(default)]
    regex: bool,
    #[serde(default)]
    ignore_case: bool,
    #[serde(default)]
    whole_word: bool,
    r#in: Option<String>,
    only: Option<Section>,
    #[serde(default)]
    context: usize,
    limit: Option<i64>,
    #[serde(default)]
    format: Format,
}

/// It reads the files themselves, so it waits for no index.
pub(super) fn answer(args: Value, call: &Call) -> Result<Answer, Failure> {
    let args: Args = read(args)?;
    let request = Request {
        texts: args.texts,
        regex: args.regex,
        ignore_case: args.ignore_case,
        whole_word: args.whole_word,
        in_path: args.r#in,
        only: args.only,
        context: args.context,
        // Less than 0 are all.
        limit: args
            .limit
            .map_or(Limit::Choice, |limit| usize::try_from(limit).map_or(Limit::All, Limit::Most)),
        bounds: Some(call.stop.bounds(MOST)),
        ..Request::default()
    };
    let config = &call.config;
    let found = search(config, open_index(config).as_ref(), &request)
        .map_err(|refusal| Failure::new(400, refusal.0))?;
    Ok(match args.format {
        Format::Json => Answer::json(js::stringify(&found)),
        Format::Text => Answer::text(to_text(&found, &request, Style::Plain), PLAIN),
    })
}
