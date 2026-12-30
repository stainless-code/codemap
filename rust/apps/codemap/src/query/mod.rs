//! `codemap query`: SQL and recipes on the index, which they can only read.

#[expect(dead_code, reason = "some options are only checked so far")]
mod args;

use std::process::ExitCode;

use codemap_answers::{Rows, errors, sql};
use codemap_db::rusqlite::types::Value;
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, TypedPaths};
use codemap_query::{Findings, Question, add_row_keys, files_changed_since};
use codemap_recipes::{Action, Catalog, read_typed, record_run};
use codemap_text::js;

use crate::Project;
use crate::args::refusal;
use crate::open::open_index;
use crate::output::{self, fail, note, print};
use args::{Asked, Format, Run};

const HELP: &str = include_str!("help.txt").trim_ascii_end();

pub(crate) fn run(project: &Project) -> ExitCode {
    let rest = &project.args.rest[1..];
    let catalog = Catalog::load(&project.state_dir());
    let typed = TypedPaths::new(&project.root);
    let recipe = match args::read(rest, &catalog) {
        Err(refusal) => return fail(refusal, args::wants_json(rest)),
        Ok(Asked::Help) => {
            print(HELP);
            return ExitCode::SUCCESS;
        }
        Ok(Asked::Run(mut run)) => {
            read_typed(&mut run.params, &typed);
            if let Some(recipe) = &run.recipe {
                catalog.notes(Some(&recipe.id)).iter().for_each(note);
            }
            return Answer::give(project, &run);
        }
        Ok(Asked::PrintSql { recipe, measures: false, .. }) => {
            catalog.notes(Some(&recipe.id)).iter().for_each(note);
            print(recipe.sql);
            return ExitCode::SUCCESS;
        }
        Ok(Asked::PrintSql { .. }) => "--position",
        Ok(Asked::PrintPlan { .. }) => "--print-plan",
        Ok(Asked::Baselines { .. }) => "--baselines",
        Ok(Asked::DropBaseline { .. }) => "--drop-baseline",
    };
    fail(not_yet(recipe), args::wants_json(rest))
}

fn not_yet(option: &str) -> Refusal {
    refusal(&format!("this version doesn't have {option} yet. Run codemap query --help for usage."))
}

/// An option that this version can't do yet.
fn missing(run: &Run) -> Option<&'static str> {
    let options = [
        ("--text", !run.search.texts.is_empty()),
        ("--ephemeral", run.ephemeral),
        ("--group-by", run.group_by.is_some()),
        ("--save-baseline", run.save_baseline.is_some()),
        ("--baseline", run.baseline.is_some()),
        ("--surface", run.surface.is_some()),
        ("--position", run.position),
        ("--base", run.base.is_some()),
        ("--format", !matches!(run.format, Format::Text | Format::Json)),
    ];
    options.into_iter().find(|(_, is_asked)| *is_asked).map(|(name, _)| name)
}

struct Answer<'a> {
    run: &'a Run,
    actions: Vec<Action>,
}

impl Answer<'_> {
    fn give(project: &Project, run: &Run) -> ExitCode {
        let is_json = run.format != Format::Text;
        let config = match project.config(&Overrides::default()) {
            Ok(config) => config,
            Err(refusal) => return fail(refusal, is_json),
        };
        let answer = Answer { run, actions: Vec::new() };
        match answer.print(&config) {
            Ok(()) => {
                record(run, &config);
                ExitCode::SUCCESS
            }
            Err(reason) => fail(reason, is_json),
        }
    }

    fn print(mut self, config: &Config) -> Result<(), String> {
        let run = self.run;
        if let Some(option) = missing(run) {
            return Err(not_yet(option).0);
        }
        let changed_files = run
            .changed_since
            .as_deref()
            .map(|since| files_changed_since(since, config))
            .transpose()?;
        let mut values: Vec<Value> = Vec::new();
        if let Some(recipe) = &run.recipe {
            values = recipe.resolve(&run.params, Some(&config.root))?.0;
            self.actions = recipe.actions_for(&run.params);
        }
        let need = Need {
            reader: "This query",
            churn: sql::reads_churn(&run.sql),
            no_update: !run.auto_index,
        };
        let db = open_index(config, &need).map_err(|refusal| refusal.0)?;
        let question = Question {
            sql: &run.sql,
            recipe: run.recipe.as_ref(),
            values: &values,
            changed_files: changed_files.as_ref(),
        };
        let rows = question.rows(&db);
        if run.row_keys {
            let mut rows = rows?.to_objects();
            let identity = run.recipe.as_ref().and_then(|recipe| recipe.identity.as_ref());
            add_row_keys(&mut rows, identity)?;
            let has_own = rows.iter().all(|row| row.contains_key("actions"));
            print(js::stringify(&rows.into_iter().collect()));
            self.note_actions(!has_own);
            return Ok(());
        }
        let has_prefix = run.format == Format::Text;
        self.print_rows(rows)
            .map_err(|reason| if has_prefix { format!("Query error: {reason}") } else { reason })
    }

    fn print_rows(&self, rows: Result<Rows, String>) -> Result<(), String> {
        let rows = rows?;
        let is_json = self.run.format == Format::Json;
        if self.run.summary {
            let group = self.run.recipe.as_ref().and_then(|recipe| recipe.group.as_ref());
            let Findings { count, in_words } = match group {
                Some(group) => Findings::in_groups(&rows.to_objects(), group)?,
                None => Findings::rows(rows.rows.len()),
            };
            if is_json {
                print(format!("{{\"count\":{count}}}"));
            } else {
                print(format!("count: {in_words}"));
            }
        } else if is_json {
            print(rows.to_json());
            let has_own = rows.columns.iter().any(|column| column == "actions");
            self.note_actions(!rows.rows.is_empty() && !has_own);
        } else {
            print(rows.to_table(output::has_colors()));
        }
        Ok(())
    }

    /// What to do with the rows goes to stderr, once, because the answer is a
    /// list of rows and nothing else.
    fn note_actions(&self, is_used: bool) {
        if is_used && !self.actions.is_empty() {
            let actions = self.actions.iter().cloned().collect();
            note(format!("@codemap/actions {}", js::stringify(&actions)));
        }
    }
}

/// Remembers that the recipe ran. Nobody misses it if that fails.
fn record(run: &Run, config: &Config) {
    let Some(recipe) = run.recipe.as_ref().filter(|_| config.recipe_recency) else {
        return;
    };
    let recorded =
        codemap_db::open(&config.database).and_then(|mut db| record_run(&mut db, &recipe.id));
    if let Err(error) = recorded {
        note(format!("[recency] write failed: {}", errors::message(&error)));
    }
}
