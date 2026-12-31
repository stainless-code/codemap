//! `query`, `query_batch` and `query_recipe`

use std::path::Path;

use codemap_answers::sql;
use codemap_changes::base_values;
use codemap_commits::{Base, Location};
use codemap_db::rusqlite::types::Value as Cell;
use codemap_index::Need;
use codemap_plan::Plan;
use codemap_project::{Config, Refusal};
use codemap_query::format::Folder;
use codemap_query::{
    Answers, Batch, Findings, GroupBy, LeftOut, Measured, Notices, Prepared, Question, Shape,
    compare_with_baseline, files_changed_since, format, group_rows,
};
use codemap_recipes::{Action, Recipe, Resolved, Values};
use codemap_search::text::Request;
use codemap_text::js;
use serde::Deserialize;
use serde_json::Value;

use super::search::MOST_HITS;
use super::{Tool, check, read};
use crate::answer::{Answer, Failure, JSON, Notes, PLAIN, SARIF};
use crate::index::Open;
use crate::log;
use crate::server::{Call, Server};

/// More than any client takes. One question must not take the memory of all.
const MOST_MEGABYTES: usize = 32;

/// How the rows of a query are shown.
#[derive(Clone, Deserialize)]
pub(super) struct Options {
    summary: Option<bool>,
    changed_since: Option<String>,
    group_by: Option<GroupBy>,
    format: Option<Format>,
    badge_style: Option<BadgeStyle>,
    baseline: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum Format {
    Json,
    Sarif,
    Annotations,
    Mermaid,
    Diff,
    DiffJson,
    Codeclimate,
    Badge,
}

impl Format {
    fn name(self) -> &'static str {
        match self {
            Self::Json => "json",
            Self::Sarif => "sarif",
            Self::Annotations => "annotations",
            Self::Mermaid => "mermaid",
            Self::Diff => "diff",
            Self::DiffJson => "diff-json",
            Self::Codeclimate => "codeclimate",
            Self::Badge => "badge",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum BadgeStyle {
    Markdown,
    Json,
}

impl Options {
    /// Of another program, which wants rows and nothing around them.
    fn foreign_format(&self) -> Option<Format> {
        self.format.filter(|format| *format != Format::Json)
    }

    fn check(&self) -> Result<(), Failure> {
        let refuse = |reason: String| Err(Failure::new(400, format!("codemap: {reason}")));
        let format = self.foreign_format();
        if self.badge_style == Some(BadgeStyle::Json) && format != Some(Format::Badge) {
            return refuse("badge_style is only valid with format=badge.".to_owned());
        }
        let group_by = self.group_by.map(|_| "group_by".to_owned());
        let format_named = format.map(|format| format!("format={}", format.name()));
        if self.baseline.is_some() {
            let others: Vec<String> =
                format_named.clone().into_iter().chain(group_by.clone()).collect();
            if !others.is_empty() {
                return refuse(format!(
                    "baseline cannot be combined with {} (different output shapes).",
                    others.join(", ")
                ));
            }
        }
        if let Some(format) = format_named {
            let summary = (self.summary == Some(true)).then(|| "summary".to_owned());
            let others: Vec<String> = summary.into_iter().chain(group_by).collect();
            if !others.is_empty() {
                return refuse(format!(
                    "{format} cannot be combined with {} (different output shapes — formatted outputs only support flat row lists).",
                    others.join(", ")
                ));
            }
        }
        Ok(())
    }

    /// A position belongs to a row, and here there are none, or others.
    fn check_for_position(&self) -> Result<(), Failure> {
        let others =
            [("summary", self.summary == Some(true)), ("baseline", self.baseline.is_some())];
        let others = others.iter().filter(|(_, is_asked)| *is_asked).map(|(name, _)| *name);
        let others: Vec<&str> = others.collect();
        if others.is_empty() {
            return Ok(());
        }
        let reason = format!(
            "codemap: position and base add columns to the rows of a recipe; they do not compose with {}.",
            others.join(", ")
        );
        Err(Failure::new(400, reason))
    }
}

/// SQL of an agent, or of a recipe with its values.
struct Statement<'a> {
    sql: &'a str,
    recipe: Option<&'a Recipe>,
    values: &'a Resolved,
    rows_sql: Option<(&'a str, &'a [Cell])>,
    actions: Vec<Action>,
    /// For the table `hits`
    search: Option<&'a Request>,
    options: &'a Options,
}

/// The answer to one statement, and what to say about it.
struct Found {
    text: String,
    content_type: Option<&'static str>,
    actions: Option<Value>,
    /// Unless the text has it
    left_out: Option<LeftOut>,
    messages: Vec<String>,
}

impl Found {
    fn json(json: String) -> Self {
        Self { text: json, content_type: None, actions: None, left_out: None, messages: Vec::new() }
    }
}

impl<'a> Statement<'a> {
    /// Without a recipe.
    fn of_sql(sql: &'a str, options: &'a Options) -> Self {
        const NONE: &Resolved = &Resolved(Vec::new());
        Self {
            sql,
            recipe: None,
            values: NONE,
            rows_sql: None,
            actions: Vec::new(),
            search: None,
            options,
        }
    }

    fn answer(&self, call: &Call, open: &Open) -> Result<Found, String> {
        let config = &*call.config;
        let bounds = call.stop.bounds(MOST_HITS);
        let changed_files = self
            .options
            .changed_since
            .as_deref()
            .map(|since| files_changed_since(since, config))
            .transpose()?;
        let question = Question {
            sql: self.sql,
            recipe: self.recipe,
            values: &self.values.0,
            rows_sql: self.rows_sql,
            changed_files: changed_files.as_ref(),
            search: self.search,
            search_bounds: Some(&bounds),
            most_megabytes: Some(MOST_MEGABYTES),
            ..Question::default()
        }
        .prepare(&open.db, config)?;
        let Notices { messages, left_out, not_measured, .. } = question.notices()?;
        let found = self.show(config, &question, not_measured.is_none(), left_out)?;
        Ok(Found { messages, ..found })
    }

    fn show(
        &self,
        config: &Config,
        question: &Prepared,
        is_measured: bool,
        left_out: Option<LeftOut>,
    ) -> Result<Found, String> {
        let Options { summary, group_by, baseline, .. } = self.options;
        let is_summary = *summary == Some(true);
        let actions = &*self.actions;
        let shape = Shape { actions, left_out: left_out.as_ref(), is_measured, is_summary };
        let group = self.recipe.and_then(|recipe| recipe.group.as_ref());
        let rows = question.rows()?;
        if let Some(name) = baseline {
            let rows = rows.into_objects();
            let (baseline, difference) =
                compare_with_baseline(question.db(), name, &rows, self.recipe)?;
            let answer = shape.comparison(&baseline, difference, rows.len());
            return Ok(Found::json(js::stringify(&answer)));
        }
        if let Some(format) = self.options.foreign_format() {
            let found = self.format(format, &rows.into_objects(), &config.root, is_measured)?;
            return Ok(Found { left_out, ..found });
        }
        if let Some(by) = *group_by {
            let groups = group_rows(rows.into_objects(), by, &config.root, group)?;
            return Ok(Found::json(js::stringify(&shape.groups(by, groups))));
        }
        if is_summary {
            let count = match group {
                Some(group) => Findings::in_groups(&rows.into_objects(), group)?.count,
                None => rows.len(),
            };
            return Ok(Found::json(js::stringify(&shape.count(count))));
        }
        let has_use = !self.actions.is_empty() && !rows.is_empty() && !rows.has_actions();
        let actions = has_use.then(|| self.actions.iter().cloned().collect());
        Ok(Found { actions, left_out, ..Found::json(rows.to_json()) })
    }

    fn format(
        &self,
        format: Format,
        rows: &[codemap_answers::Row],
        root: &Path,
        is_measured: bool,
    ) -> Result<Found, String> {
        format::unusable_rows(format.name(), rows, false).iter().for_each(log);
        let recipe = self.recipe;
        let folder = Folder::of(root);
        let (text, content_type) = match format {
            Format::Sarif => (format::sarif(rows, recipe, &folder), SARIF),
            Format::Annotations => (format::annotations(rows, &folder), PLAIN),
            Format::Codeclimate => (format::codeclimate(rows, recipe, &folder), JSON),
            Format::Mermaid => (format::mermaid(rows, recipe)?, PLAIN),
            Format::Badge => {
                let group = recipe.and_then(|recipe| recipe.group.as_ref());
                let count = is_measured.then_some(Findings::count(rows, group)?.count);
                if self.options.badge_style == Some(BadgeStyle::Json) {
                    (format::badge_json(count), JSON)
                } else {
                    (format::badge(count), PLAIN)
                }
            }
            Format::Diff => (format::diff(rows, root), PLAIN),
            Format::DiffJson => (format::diff_json(rows, root), JSON),
            Format::Json => unreachable!("the options were checked"),
        };
        Ok(Found { content_type: Some(content_type), ..Found::json(text) })
    }
}

pub(super) fn open(
    server: &'static Server,
    reads_churn: bool,
    call: &Call,
) -> Result<Open, Failure> {
    let need = Need { reader: "This query", churn: reads_churn, no_update: false };
    server.index.open(&call.config, &need, call)
}

fn send(found: Found, open: Open) -> Answer {
    let Found { text, content_type, actions, left_out, messages } = found;
    let answer = match content_type {
        Some(content_type) => Answer::text(text, content_type),
        None => Answer::json(text),
    };
    Answer {
        notes: Notes { warning: joined(&messages), actions, left_out, ..Notes::default() },
        ..answer.with(open)
    }
}

pub(super) fn joined(messages: &[String]) -> Option<String> {
    (!messages.is_empty()).then(|| messages.join(" "))
}

fn failure(reason: String) -> Failure {
    let status = if reason.contains("no baseline named") { 404 } else { 400 };
    Failure::new(status, reason)
}

#[derive(Deserialize)]
struct One {
    sql: String,
    texts: Option<Vec<String>>,
    #[serde(default)]
    regex: bool,
    #[serde(default)]
    ignore_case: bool,
    #[serde(default)]
    whole_word: bool,
    r#in: Option<String>,
    #[serde(flatten)]
    options: Options,
}

pub(super) fn one(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let One { sql, texts, regex, ignore_case, whole_word, r#in, options } = read(args)?;
    if texts.is_none() && (regex || ignore_case || whole_word || r#in.is_some()) {
        let reason = "regex, ignore_case, whole_word and in are for `texts`.";
        return Err(Failure::new(400, reason));
    }
    options.check()?;
    let open = open(server, sql::reads_churn(&sql), call)?;
    let search = texts.map(|texts| Request {
        texts,
        regex,
        ignore_case,
        whole_word,
        in_path: r#in,
        ..Request::default()
    });
    let statement = Statement { search: search.as_ref(), ..Statement::of_sql(&sql, &options) };
    let found = statement.answer(call, &open).map_err(failure)?;
    Ok(send(found, open))
}

pub(super) fn batch(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let batch: Batch = read(args)?;
    let open = open(server, batch.reads_churn(), call)?;
    let Answers { texts, messages } = batch.answer(&open.db, &call.config, Some(MOST_MEGABYTES));
    let found = Found::json(format!("[{}]", texts.join(",")));
    Ok(send(Found { messages, ..found }, open))
}

/// The arguments of `query_batch`, or what is wrong with them.
pub fn read_batch(args: Value) -> Result<Batch, String> {
    let tool = Tool::find("query_batch").expect("the list has it");
    let args = check(tool.name(), tool.schema(), args, &|_| Vec::new())
        .map_err(|issues| issues.for_http())?;
    read(args).map_err(|failure| failure.message)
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

/// What the recipe measured at the base, as JSON.
fn read_base(
    server: &'static Server,
    call: &Call,
    question: Question,
    measured: &Measured,
    base: &str,
) -> Result<String, Failure> {
    let place = &server.settings.place;
    let location = Location {
        root: &place.root,
        state_dir: &place.state_dir,
        config_file: place.config_file.as_deref(),
    };
    let mut unprepared = None;
    let prepare = |base: &Base| {
        server.index.prepare_base(base, call).map_err(|failure| {
            let reason = failure.message.clone();
            unprepared = Some(failure);
            reason
        })
    };
    let warn = &mut |line: &str| log(line);
    base_values(question, measured, &call.config, location, base, prepare, warn)
        .map_err(|reason| unprepared.unwrap_or_else(|| failure(reason)))
}

pub(super) fn recipe(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let OfRecipe { recipe: id, params, position, base, options } = read(args)?;
    let catalog = server.catalog();
    let recipe =
        catalog.find(&id).ok_or_else(|| Failure::new(404, catalog.unknown(&id, "codemap")))?;
    options.check()?;
    let has_position = position == Some(true);
    if has_position || base.is_some() {
        options.check_for_position()?;
    }
    let root = &call.config.root;
    let values = recipe.resolve(&params, Some(root)).map_err(failure)?;
    let measured = (has_position || base.is_some())
        .then(|| Measured::new(&recipe, &params, root, &catalog))
        .transpose()
        .map_err(failure)?;
    let base_values = match (&measured, &base) {
        (Some(measured), Some(base)) => {
            let question = Question {
                sql: &recipe.sql,
                recipe: Some(&recipe),
                values: &values.0,
                ..Question::default()
            };
            vec![Cell::Text(read_base(server, call, question, measured, base)?)]
        }
        _ => Vec::new(),
    };
    let need =
        Need { reader: "This query", churn: sql::reads_churn(&recipe.sql), no_update: false };
    let choose = || {
        Plan::part_to_keep(&call.config, &recipe, &values)
            .map_err(|problem| Refusal(problem.to_string()))
    };
    // A position needs all others to compare with.
    let open = if measured.is_some() {
        server.index.open(&call.config, &need, call)?
    } else {
        server.index.open_part(&call.config, &need, &choose, call)?
    };
    let measured_sql = measured.map(|measured| measured.sql(has_position, base.is_some()));
    let statement = Statement {
        sql: &recipe.sql,
        recipe: Some(&recipe),
        values: &values,
        rows_sql: measured_sql.as_deref().map(|sql| (sql, &*base_values)),
        actions: recipe.actions_for(&params),
        search: None,
        options: &options,
    };
    let found = statement.answer(call, &open).map_err(failure)?;
    Server::remember_run(&call.config, &recipe.id);
    Ok(send(found, open))
}
