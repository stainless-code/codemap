use codemap_db::rusqlite::Connection;
use codemap_edits::{
    Consent, Mode, Problem, Recipe, Request, apply_recipe, apply_rows, apply_until_empty, commit,
    read_rows,
};
use codemap_index::Need;
use codemap_recipes::Values;
use serde::Deserialize;
use serde_json::Value;

use super::{read, whole_number};
use crate::answer::{Answer, Failure, to_json};
use crate::server::{Call, Server};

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
    fn check(&self) -> Result<(), &'static str> {
        if self.dry_run && self.yes {
            return Err("dry_run and yes are mutually exclusive (dry_run never writes).");
        }
        if !self.dry_run && !self.yes {
            return Err(
                "this tool writes files. Pass {yes: true} for non-interactive runs, or {dry_run: true} for preview.",
            );
        }
        Ok(())
    }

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

pub(super) fn answer(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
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
    args.check().map_err(refuse)?;
    let Args { recipe, rows, dry_run, .. } = &args;
    let mode = if *dry_run { Mode::DryRun } else { Mode::Apply };
    // The end of the server waits for files that are being written.
    server.life.writing(|| match (recipe, rows) {
        (Some(id), _) => run_recipe(server, id, &args, mode, call),
        (None, Some(rows)) => run_rows(server, rows.clone(), mode, call),
        (None, None) => Err(refuse("pass recipe or rows.")),
    })
}

fn failure_of(problem: &Problem) -> Failure {
    let status = if matches!(problem, Problem::Refused(_)) { 400 } else { 500 };
    Failure::new(status, problem.to_string())
}

fn open(server: &'static Server, call: &Call) -> Result<Connection, Failure> {
    let need = Need { reader: "This apply", churn: false, no_update: false };
    server.index.open(&server.project.config, &need, call).map(|open| open.db)
}

fn run_recipe(
    server: &'static Server,
    id: &str,
    args: &Args,
    mode: Mode,
    call: &Call,
) -> Result<Answer, Failure> {
    let config = &server.project.config;
    let catalog = server.catalog();
    let recipe =
        catalog.find(id).ok_or_else(|| Failure::new(404, catalog.unknown(id, "codemap")))?;
    let params = args.params.clone().unwrap_or_default();
    let values =
        recipe.resolve(&params, Some(&config.root)).map_err(|reason| Failure::new(400, reason))?.0;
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
    let done = if args.until_empty == Some(true) {
        let most = args.max_passes.unwrap_or(MOST_PASSES);
        let mut open = |_: &[String]| {
            // Each pass may wait as long as a call.
            let call = Call::new(call.stop.clone());
            open(server, &call).map_err(|failure| Problem::Refused(failure.message))
        };
        apply_until_empty(&request, most, &mut open)
    } else {
        apply_recipe(&open(server, call)?, &request)
    };
    let done = done.map_err(|problem| failure_of(&problem))?;
    if let Some(message) = &args.commit_message {
        commit(&config.root, message, &done).map_err(|problem| failure_of(&problem))?;
    }
    Ok(Answer::json(to_json(&done)))
}

fn run_rows(
    server: &'static Server,
    rows: Value,
    mode: Mode,
    call: &Call,
) -> Result<Answer, Failure> {
    let config = &server.project.config;
    let rows = read_rows(rows).map_err(|problem| failure_of(&problem))?;
    // Rows alone don't need an index, but one that is there is asked.
    let db = config.database.exists().then(|| open(server, call)).transpose()?;
    let done = apply_rows(db.as_ref(), &config.root, &rows, mode)
        .map_err(|problem| failure_of(&problem))?;
    Ok(Answer::json(to_json(&done)))
}
