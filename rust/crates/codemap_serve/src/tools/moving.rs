use codemap_edits::{Mode, MoveRequest, commit_move, move_files};
use codemap_index::Need;
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::apply::{check_consent, failure_of};
use super::read;
use crate::answer::{Answer, Failure};
use crate::checkout::{Call, Checkout};
use crate::index::Open;

#[derive(Deserialize)]
struct Args {
    from: String,
    to: String,
    #[serde(default)]
    dry_run: bool,
    #[serde(default)]
    yes: bool,
    #[serde(default)]
    keep_export: bool,
    commit_message: Option<String>,
}

pub(super) fn answer(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Args { from, to, dry_run, yes, keep_export, commit_message } = read(args)?;
    check_consent(dry_run, yes)
        .map_err(|reason| Failure::new(400, format!("codemap move: {reason}")))?;
    let config = &call.config;
    let request = MoveRequest {
        config,
        from: &from,
        to: &to,
        mode: if dry_run { Mode::DryRun } else { Mode::Apply },
        commits: commit_message.is_some(),
        keeps_export: keep_export,
    };
    // The end of the server waits for files that are being written.
    checkout.life.writing(|| {
        let need = Need { reader: "This move", churn: false, no_update: false };
        let Open { db, freshness, has_news, .. } = checkout.index.open(config, &need, call)?;
        let done = move_files(&db, &request).map_err(|problem| failure_of(&problem))?;
        if let Some(message) = &commit_message {
            commit_move(&config.root, message, &done).map_err(|problem| failure_of(&problem))?;
        }
        Ok(Answer { freshness: Some(freshness), has_news, ..Answer::json(js::stringify(&done)) })
    })
}
