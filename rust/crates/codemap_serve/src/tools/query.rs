//! `query`, `query_batch` and `query_recipe`

use codemap_answers::sql;
use codemap_db::rusqlite::types::Value as Cell;
use codemap_index::Need;
use codemap_query::{Findings, Question, files_changed_since};
use codemap_recipes::{Recipe, Values, record_run};
use serde::Deserialize;
use serde_json::{Value, json};

use super::read;
use crate::answer::{Answer, Failure, Notes};
use crate::index::Open;
use crate::log;
use crate::server::{Call, Server};

/// How the rows of a query are shown.
#[derive(Clone, Deserialize)]
struct Options {
    summary: Option<bool>,
    changed_since: Option<String>,
    // Not here yet
    group_by: Option<String>,
    format: Option<String>,
    badge_style: Option<String>,
    baseline: Option<String>,
}

impl Options {
    fn check(&self) -> Result<(), Failure> {
        let format = self.format.as_deref().filter(|format| *format != "json");
        not_yet(&[
            ("group_by", self.group_by.is_some()),
            ("format", format.is_some()),
            ("badge_style", self.badge_style.is_some()),
            ("baseline", self.baseline.is_some()),
        ])
    }
}

fn not_yet(arguments: &[(&str, bool)]) -> Result<(), Failure> {
    let asked = arguments.iter().find(|(_, is_asked)| *is_asked);
    asked.map_or(Ok(()), |(name, _)| {
        let message = format!("This version of codemap doesn't have the argument `{name}` yet.");
        Err(Failure::new(501, message))
    })
}

/// SQL of an agent, or of a recipe with its values.
struct Statement<'a> {
    sql: &'a str,
    recipe: Option<&'a Recipe>,
    values: &'a [Cell],
    options: &'a Options,
}

/// Rows, or how many there are.
struct Found {
    json: String,
    has_rows_without_actions: bool,
}

impl Statement<'_> {
    fn answer(&self, server: &Server, open: &Open) -> Result<Found, String> {
        let Options { summary, changed_since, .. } = self.options;
        let changed_files = changed_since
            .as_deref()
            .map(|since| files_changed_since(since, &server.project.config))
            .transpose()
            .map_err(|reason| reason.replace("--changed-since", "changed_since"))?;
        let question = Question {
            sql: self.sql,
            recipe: self.recipe,
            values: self.values,
            changed_files: changed_files.as_ref(),
        };
        let rows = question.rows(&open.db, &server.project.config)?;
        if *summary == Some(true) {
            let group = self.recipe.and_then(|recipe| recipe.group.as_ref());
            let findings = match group {
                Some(group) => Findings::in_groups(&rows.to_objects(), group)?,
                None => Findings::rows(rows.rows.len()),
            };
            let count = findings.count;
            let json = json!({ "count": count }).to_string();
            return Ok(Found { json, has_rows_without_actions: false });
        }
        let has_own = rows.columns.iter().any(|column| column == "actions");
        let has_rows_without_actions = !rows.rows.is_empty() && !has_own;
        Ok(Found { json: rows.to_json(), has_rows_without_actions })
    }
}

fn open(server: &'static Server, reads_churn: bool, call: &Call) -> Result<Open, Failure> {
    let need = Need { reader: "This query", churn: reads_churn, no_update: false };
    server.index.open(&server.project.config, &need, call)
}

#[derive(Deserialize)]
struct One {
    sql: String,
    texts: Option<Vec<String>>,
    regex: Option<bool>,
    ignore_case: Option<bool>,
    whole_word: Option<bool>,
    r#in: Option<String>,
    #[serde(flatten)]
    options: Options,
}

pub(super) fn one(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let One { sql, texts, regex, ignore_case, whole_word, r#in, options } = read(args)?;
    options.check()?;
    not_yet(&[
        ("texts", texts.is_some()),
        ("regex", regex.is_some()),
        ("ignore_case", ignore_case.is_some()),
        ("whole_word", whole_word.is_some()),
        ("in", r#in.is_some()),
    ])?;
    let open = open(server, sql::reads_churn(&sql), call)?;
    let statement = Statement { sql: &sql, recipe: None, values: &[], options: &options };
    let found = statement.answer(server, &open).map_err(|reason| Failure::new(400, reason))?;
    Ok(Answer::json(found.json).with(open))
}

#[derive(Deserialize)]
struct Batch {
    statements: Vec<Item>,
    #[serde(flatten)]
    options: Options,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Item {
    Sql(String),
    WithOptions {
        sql: String,
        #[serde(flatten)]
        options: Options,
    },
}

impl Item {
    /// What the item doesn't say comes from the batch.
    fn with(self, batch: &Options) -> (String, Options) {
        match self {
            Self::Sql(sql) => (sql, batch.clone()),
            Self::WithOptions { sql, options } => {
                let options = Options {
                    summary: options.summary.or(batch.summary),
                    changed_since: options.changed_since.or_else(|| batch.changed_since.clone()),
                    group_by: options.group_by.or_else(|| batch.group_by.clone()),
                    ..options
                };
                (sql, options)
            }
        }
    }
}

/// A statement that fails doesn't stop the others.
pub(super) fn batch(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let Batch { statements, options: batch } = read(args)?;
    let statements: Vec<(String, Options)> =
        statements.into_iter().map(|item| item.with(&batch)).collect();
    statements.iter().try_for_each(|(_, options)| options.check())?;
    let open = open(server, statements.iter().any(|(sql, _)| sql::reads_churn(sql)), call)?;
    let answers: Vec<String> = statements
        .iter()
        .map(|(sql, options)| {
            let statement = Statement { sql, recipe: None, values: &[], options };
            let found = statement.answer(server, &open).map(|found| found.json);
            found.unwrap_or_else(|reason| json!({ "error": reason }).to_string())
        })
        .collect();
    Ok(Answer::json(format!("[{}]", answers.join(","))).with(open))
}

#[derive(Deserialize)]
struct OfRecipe {
    recipe: String,
    #[serde(default)]
    params: Values,
    position: Option<bool>,
    base: Option<String>,
    #[serde(flatten)]
    options: Options,
}

pub(super) fn recipe(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let OfRecipe { recipe: id, params, position, base, options } = read(args)?;
    let catalog = server.catalog();
    let recipe =
        catalog.find(&id).ok_or_else(|| Failure::new(404, catalog.unknown(&id, "codemap")))?;
    options.check()?;
    not_yet(&[("position", position == Some(true)), ("base", base.is_some())])?;
    let config = &server.project.config;
    let refuse = |reason: String| Failure::new(400, reason);
    let values = recipe.resolve(&params, Some(&config.root)).map_err(refuse)?.0;
    let open = open(server, sql::reads_churn(&recipe.sql), call)?;
    let statement =
        Statement { sql: &recipe.sql, recipe: Some(&recipe), values: &values, options: &options };
    let found = statement.answer(server, &open).map_err(refuse)?;
    let actions = recipe.actions_for(&params);
    let actions = (found.has_rows_without_actions && !actions.is_empty())
        .then(|| actions.into_iter().collect());
    let mut answer = Answer::json(found.json).with(open);
    answer.notes = Notes { actions, ..Notes::default() };
    if config.recipe_recency {
        remember(server, &recipe.id);
    }
    Ok(answer)
}

/// Remembers that the recipe ran. Nobody misses it if that fails.
fn remember(server: &Server, recipe: &str) {
    let recorded = codemap_db::open(&server.project.config.database)
        .and_then(|mut db| record_run(&mut db, recipe));
    if let Err(error) = recorded {
        log(format!("[recency] write failed: {}", codemap_db::message(&error)));
    }
}
