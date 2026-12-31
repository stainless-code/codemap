use codemap_changes::changes::{
    DEFAULT_BASE, DEFAULT_LIMIT, Problem, Question, SettingsOfChange, find_base, find_facts, render,
};
use codemap_commits::{Base, Location};
use codemap_index::Need;
use codemap_project::Config;
use codemap_project::config::Overrides;
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::{Opened, read};
use crate::answer::{Answer, Failure, PLAIN};
use crate::checkout::{Call, Checkout};
use crate::log;

#[derive(Deserialize)]
struct Args {
    base: Option<String>,
    /// -1 for all
    limit: Option<i64>,
    #[serde(default)]
    format: Format,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    #[default]
    Markdown,
    Json,
}

pub(super) fn answer(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Args { base, limit, format } = read(args)?;
    let limit = match limit {
        Some(limit) => usize::try_from(limit).ok(),
        None => Some(DEFAULT_LIMIT),
    };
    let location = checkout.settings.place.location(call.trusts_base);
    let Location { root, state_dir, .. } = location;
    let base = find_base(root, base.as_deref().unwrap_or(DEFAULT_BASE))?;
    let warn = &mut |line: &str| log(line);
    let loaded = Some(call.config.user.clone());
    let settings = SettingsOfChange::read(location, &base.commit, loaded, warn)?;
    let user = settings.user.clone();
    let config = Config::resolve(root, state_dir, user, &Overrides::default(), warn)?;
    let (commit, user) = (&*base.commit, &settings.user);
    let old = Base { config: &config, commit, user, with_all_files: false };
    checkout.index.prepare_base(&old, call)?;

    let mut opened = Opened::default();
    let need = Need { reader: "codemap changes", churn: false, no_update: false };
    let open = || opened.take(checkout.index.open(&config, &need, call));
    let question = Question { config: &config, base, settings, limit };
    let found = find_facts(question, open, warn);
    let facts = opened.found(found)?;
    let answer = match format {
        Format::Json => Answer::json(js::stringify(&facts)),
        Format::Markdown => Answer::text(render(&facts), PLAIN),
    };
    Ok(opened.describe(answer))
}

impl From<Problem> for Failure {
    fn from(problem: Problem) -> Self {
        let status = if matches!(problem, Problem::Refusal(_)) { 400 } else { 500 };
        Self::new(status, problem.to_string())
    }
}
