use codemap_edits::{
    Consent, Mode, Problem, Recipe, Request, apply_recipe, apply_rows, apply_until_empty, commit,
    read_rows,
};
use codemap_index::{Freshness, Need};
use codemap_recipes::Values;
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::{read, whole_number};
use crate::answer::{Answer, Failure};
use crate::checkout::{Call, Checkout};
use crate::index::Open;

const MOST_PASSES: u32 = 10;

#[derive(Default, Deserialize)]
struct Args {
    recipe: Option<String>,
    rows: Option<Value>,
    params: Option<Values>,
    #[serde(default)]
    dry_run: bool,
    #[serde(default)]
    yes: bool,
    force: Option<bool>,
    until_empty: Option<bool>,
    #[serde(default, deserialize_with = "whole_number")]
    max_passes: Option<u32>,
    commit_message: Option<String>,
}

impl Args {
    /// The arguments that say something about a recipe.
    fn of_recipe(&self) -> Vec<&'static str> {
        let given = [
            ("recipe", self.recipe.is_some()),
            ("params", self.params.is_some()),
            ("force", self.force.is_some()),
            ("until_empty", self.until_empty.is_some()),
            ("max_passes", self.max_passes.is_some()),
            ("commit_message", self.commit_message.is_some()),
        ];
        given.into_iter().filter_map(|(name, is_given)| is_given.then_some(name)).collect()
    }
}

/// Nobody can be asked, so the call has to say it.
pub(super) const fn check_consent(is_dry_run: bool, is_agreed: bool) -> Result<(), &'static str> {
    match (is_dry_run, is_agreed) {
        (true, true) => Err("dry_run and yes are mutually exclusive (dry_run never writes)."),
        (false, false) => Err(
            "this tool writes files. Pass {yes: true} for non-interactive runs, or {dry_run: true} for preview.",
        ),
        _ => Ok(()),
    }
}

pub(super) fn answer(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let args: Args = read(args)?;
    let refuse = |reason: &str| Failure::new(400, format!("codemap apply: {reason}"));
    let of_recipe = args.of_recipe();
    match (&args.recipe, &args.rows) {
        (None, None) => return Err(refuse("pass recipe or rows.")),
        (_, Some(_)) if !of_recipe.is_empty() => {
            let names = of_recipe.join(", ");
            return Err(refuse(&format!("rows can't be combined with {names}.")));
        }
        _ => {}
    }
    check_consent(args.dry_run, args.yes).map_err(refuse)?;
    let Args { recipe, rows, dry_run, .. } = &args;
    let mode = if *dry_run { Mode::DryRun } else { Mode::Apply };
    // The end of the server waits for files that are being written.
    checkout.life.writing(|| match (recipe, rows) {
        (Some(id), _) => run_recipe(checkout, id, &args, mode, call),
        (None, Some(rows)) => run_rows(checkout, rows.clone(), mode, call),
        (None, None) => Err(refuse("pass recipe or rows.")),
    })
}

pub(super) fn failure_of(problem: &Problem) -> Failure {
    let status = if matches!(problem, Problem::Refused(_)) { 400 } else { 500 };
    Failure::new(status, problem.to_string())
}

fn open(checkout: &Checkout, call: &Call) -> Result<Open, Failure> {
    let need = Need { reader: "This apply", churn: false, no_update: false };
    checkout.index.open(&call.config, &need, call)
}

/// With the state of the index that the rows come from, before the edits.
fn answer_from(done: &codemap_edits::Answer, news: Option<(Freshness, bool)>) -> Answer {
    let has_news = news.as_ref().is_some_and(|(_, has_news)| *has_news);
    let freshness = news.map(|(freshness, _)| freshness);
    Answer { freshness, has_news, ..Answer::json(js::stringify(done)) }
}

fn run_recipe(
    checkout: &Checkout,
    id: &str,
    args: &Args,
    mode: Mode,
    call: &Call,
) -> Result<Answer, Failure> {
    let config = &call.config;
    let catalog = checkout.catalog();
    let recipe =
        catalog.find(id).ok_or_else(|| Failure::new(404, catalog.unknown(id, "codemap")))?;
    let params = args.params.clone().unwrap_or_default();
    let values = recipe
        .resolve_edits(&params, Some(&config.root))
        .map_err(|reason| Failure::new(400, reason))?
        .0;
    let request = Request {
        config,
        recipe: Recipe {
            id,
            sql: &recipe.sql,
            is_bundled: !recipe.is_own,
            auto_fixable: recipe.auto_fixable(),
        },
        values: &values,
        mode,
        consent: if args.yes { Consent::Option } else { Consent::None },
        is_forced: args.force == Some(true),
        commits: args.commit_message.is_some(),
    };
    let mut news = None;
    let mut open = |call: &Call| {
        let Open { db, freshness, has_news, .. } = open(checkout, call)?;
        news = Some((freshness, has_news));
        Ok(db)
    };
    let done = if args.until_empty == Some(true) {
        let most = args.max_passes.unwrap_or(MOST_PASSES);
        // Each pass may wait as long as a call.
        let mut open_again = |_: &[String]| {
            open(&call.anew()).map_err(|failure: Failure| Problem::Refused(failure.message))
        };
        apply_until_empty(&request, most, &mut open_again)
    } else {
        apply_recipe(&open(call)?, &request)
    };
    let done = done.map_err(|problem| failure_of(&problem))?;
    if let Some(message) = &args.commit_message {
        commit(&config.root, message, &done).map_err(|problem| failure_of(&problem))?;
    }
    Ok(answer_from(&done, news))
}

fn run_rows(checkout: &Checkout, rows: Value, mode: Mode, call: &Call) -> Result<Answer, Failure> {
    let config = &call.config;
    let rows = read_rows(rows).map_err(|problem| failure_of(&problem))?;
    // Rows alone don't need an index, but one that is there is asked.
    let index = config.database.exists().then(|| open(checkout, call)).transpose()?;
    let db = index.as_ref().map(|index| &index.db);
    let done = apply_rows(db, &config.root, &rows, mode).map_err(|problem| failure_of(&problem))?;
    Ok(answer_from(&done, index.map(|index| (index.freshness, index.has_news))))
}
