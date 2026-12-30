use codemap_changes::changes::{
    DEFAULT_BASE, DEFAULT_LIMIT, Problem, Question, SettingsOfChange, find_base, find_facts, render,
};
use codemap_commits::{Base, Location};
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal};
use serde::Deserialize;
use serde_json::Value;

use super::read;
use crate::answer::{Answer, Failure, PLAIN, to_json};
use crate::log;
use crate::server::{Call, Server};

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

pub(super) fn answer(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Args { base, limit, format } = read(args)?;
    let limit = match limit {
        Some(limit) => usize::try_from(limit).ok(),
        None => Some(DEFAULT_LIMIT),
    };
    let place = &server.settings.place;
    let (root, state_dir) = (&*place.root, &*place.state_dir);
    let base = find_base(root, base.as_deref().unwrap_or(DEFAULT_BASE))?;
    let location = Location { root, state_dir, config_file: place.config_file.as_deref() };
    let warn = &mut |line: &str| log(line);
    let loaded = Some(call.config.user.clone());
    let settings = SettingsOfChange::read(location, &base.commit, loaded, warn)?;
    let config =
        Config::resolve(root, state_dir, settings.user.clone(), &Overrides::default(), warn)?;
    let old =
        Base { config: &config, commit: &base.commit, user: &settings.user, with_all_files: false };
    server.index.prepare_base(&old, call)?;

    let mut opened = Ok(None);
    let open = || {
        let need = Need { reader: "codemap changes", churn: false, no_update: false };
        match server.index.open(&config, &need, call) {
            Ok(open) => {
                opened = Ok(Some((open.freshness, open.has_news)));
                Ok(open.db)
            }
            Err(failure) => {
                let refusal = Refusal(failure.message.clone());
                opened = Err(failure);
                Err(refusal)
            }
        }
    };
    let question = Question { config: &config, base, settings, limit };
    let found = find_facts(question, open, warn);
    let opened = opened?;
    let facts = found.map_err(|problem| {
        let status = if matches!(problem, Problem::Refusal(_)) { 400 } else { 500 };
        Failure::new(status, problem.to_string())
    })?;
    let answer = match format {
        Format::Json => Answer::json(to_json(&facts)),
        Format::Markdown => Answer::text(render(&facts), PLAIN),
    };
    Ok(match opened {
        Some((freshness, has_news)) => Answer { freshness: Some(freshness), has_news, ..answer },
        None => answer,
    })
}
