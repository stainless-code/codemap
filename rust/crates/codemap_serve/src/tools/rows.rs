//! Rows that somebody keeps: `save_baseline`, `list_baselines`,
//! `drop_baseline` and `decision_surface`

use std::path::Path;
use std::time::SystemTime;

use codemap_answers::{errors, sql};
use codemap_project::git;
use codemap_query::signals::{Asked, params_as_text};
use codemap_query::{
    Baseline, DroppedBaseline, Notices, Question, drop_baseline, files_changed_since,
    list_baselines, save_baseline, surface,
};
use codemap_recipes::{Recipe, Resolved, Values};
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::query::{joined, open};
use super::read;
use super::search::MOST_HITS;
use crate::answer::{Answer, Failure, Notes};
use crate::checkout::{Call, Checkout};
use crate::index::to_write;

/// SQL, or a recipe with its values.
struct Source {
    sql: String,
    recipe: Option<Recipe>,
    values: Resolved,
}

fn refuse(reason: impl Into<String>) -> Failure {
    Failure::new(400, reason)
}

impl Source {
    /// `unknown` says that there is no recipe with this id.
    fn read(
        checkout: &Checkout,
        root: &Path,
        sql: Option<String>,
        recipe: Option<&str>,
        params: Option<&Values>,
        unknown: impl FnOnce(&str) -> String,
    ) -> Result<Self, Failure> {
        let Some(id) = recipe else {
            let sql = sql.unwrap_or_default();
            return Ok(Self { sql, recipe: None, values: Resolved(Vec::new()) });
        };
        let recipe = checkout.catalog().find(id).ok_or_else(|| Failure::new(404, unknown(id)))?;
        let given = params.cloned().unwrap_or_default();
        let values = recipe.resolve(&given, Some(root)).map_err(refuse)?;
        Ok(Self { sql: recipe.sql.clone(), recipe: Some(recipe), values })
    }
}

#[derive(Deserialize)]
struct Save {
    name: String,
    sql: Option<String>,
    recipe: Option<String>,
    params: Option<Values>,
}

pub(super) fn save(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Save { name, sql, recipe, params } = read(args)?;
    if sql.is_some() == recipe.is_some() {
        return Err(refuse("save_baseline: pass exactly one of `sql` or `recipe`."));
    }
    let unknown = |id: &str| {
        checkout.catalog().problem(id).unwrap_or_else(|| {
            format!("save_baseline: unknown recipe \"{id}\". List available recipes via the codemap://recipes resource.")
        })
    };
    let Source { sql, recipe, values } = Source::read(
        checkout,
        &call.config.root,
        sql,
        recipe.as_deref(),
        params.as_ref(),
        unknown,
    )?;
    let open = open(checkout, sql::reads_churn(&sql), call)?;
    let config = &call.config;
    let bounds = call.stop.bounds(MOST_HITS);
    let question = Question {
        sql: &sql,
        recipe: recipe.as_ref(),
        values: &values.0,
        search_bounds: Some(&bounds),
        ..Question::default()
    }
    .prepare(&open.db, config)
    .map_err(refuse)?;
    let notices = question.notices().map_err(refuse)?;
    if let Some(reason) = notices.not_measured {
        return Err(refuse(format!("codemap: baseline \"{name}\" not saved. {reason}")));
    }
    let rows = question.rows().map_err(refuse)?.into_objects();
    let commit = git::head(&config.root);
    let baseline = Baseline {
        name,
        recipe_id: recipe.map(|recipe| recipe.id),
        row_count: rows.len(),
        git_ref: Some(commit).filter(|commit| !commit.is_empty()),
        created_at: now(),
    };
    let db = to_write(config)?;
    save_baseline(&db, &baseline, &sql, &rows).map_err(|error| Failure::of_index(&error))?;
    Ok(Answer::json(js::stringify(&baseline.saved())).with(open))
}

pub(super) fn list(checkout: &Checkout, call: &Call) -> Result<Answer, Failure> {
    let open = checkout.index.open_any(&call.config, "list_baselines", call)?;
    let baselines = list_baselines(&open.db).map_err(|error| Failure::of_index(&error))?;
    Ok(Answer::json(baselines.to_json()).with(open))
}

#[derive(Deserialize)]
struct Drop {
    name: String,
}

pub(super) fn drop(checkout: &Checkout, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Drop { name } = read(args)?;
    let config = &call.config;
    let open = checkout.index.open_any(config, "drop_baseline", call)?;
    let db = to_write(config)?;
    if drop_baseline(&db, &name).map_err(|error| Failure::of_index(&error))? {
        return Ok(Answer::json(js::stringify(&DroppedBaseline { dropped: &name })).with(open));
    }
    let reason = format!(
        "drop_baseline: no baseline named \"{name}\". Call list_baselines for the catalog."
    );
    Err(Failure::new(404, reason))
}

#[derive(Deserialize)]
struct Surface {
    sql: Option<String>,
    recipe: Option<String>,
    params: Option<Values>,
    changed_since: Option<String>,
}

pub(super) fn decision_surface(
    checkout: &Checkout,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    let Surface { sql, recipe, params, changed_since } = read(args)?;
    if sql.is_some() == recipe.is_some() {
        return Err(refuse("decision_surface: pass exactly one of `sql` or `recipe`."));
    }
    if sql.is_some() && params.is_some() {
        return Err(refuse(
            "decision_surface: `params` applies only with `recipe`; ad-hoc `sql` has no declared params.",
        ));
    }
    let unknown = |id: &str| checkout.catalog().unknown(id, "codemap");
    let Source { sql, recipe, values } = Source::read(
        checkout,
        &call.config.root,
        sql,
        recipe.as_deref(),
        params.as_ref(),
        unknown,
    )?;
    let recipe = recipe.as_ref();
    let config = &call.config;
    let changed_files = changed_since
        .map(|since| files_changed_since(&since, config))
        .transpose()
        .map_err(refuse)?;
    let open = open(checkout, sql::reads_churn(&sql), call)?;
    let bounds = call.stop.bounds(MOST_HITS);
    let question = Question {
        sql: &sql,
        recipe,
        values: &values.0,
        changed_files: changed_files.as_ref(),
        search_bounds: Some(&bounds),
        ..Question::default()
    }
    .prepare(&open.db, config)
    .map_err(refuse)?;
    let Notices { messages, left_out, .. } = question.notices().map_err(refuse)?;
    let rows = question.rows().map_err(refuse)?.into_objects();
    let params = recipe.map_or_default(|recipe| params_as_text(recipe.params(), &values));
    let asked = Asked { recipe: recipe.map(|recipe| &*recipe.id), sql: &sql, params: &params };
    let commit = git::head(&config.root);
    let document = surface(&open.db, &asked, recipe, &rows, &commit).map_err(refuse)?;
    if let Some(recipe) = recipe {
        Checkout::remember_run(&call.config, &recipe.id);
    }
    let answer = Answer::json(js::stringify(&document)).with(open);
    let notes = Notes { warning: joined(&messages), left_out, ..Notes::default() };
    Ok(Answer { notes, ..answer })
}

/// Milliseconds since 1970.
fn now() -> i64 {
    let passed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
    i64::try_from(passed.as_millis()).unwrap_or(i64::MAX)
}

impl Failure {
    pub(crate) fn of_index(error: &codemap_db::rusqlite::Error) -> Self {
        Self::new(500, errors::message(error))
    }
}
