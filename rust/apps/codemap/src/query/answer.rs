//! Runs one query and prints its answer in the form that somebody wants.

use std::path::Path;
use std::process::ExitCode;
use std::time::SystemTime;

use codemap_answers::{Row, Rows, errors, objects_to_table, sql};
use codemap_changes::base_values;
use codemap_db::rusqlite::types::Value as Cell;
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, git};
use codemap_query::format::Folder;
use codemap_query::signals::{Asked, params_as_text};
use codemap_query::{
    Baseline, Difference, Findings, Found, GroupBy, LeftOut, Measured, Notices, Prepared, Question,
    Shape, add_row_keys, compare_with_baseline, files_changed_since, format, group_rows,
    save_baseline, surface, write_surface,
};
use codemap_recipes::{Action, Catalog, Resolved, record_run};
use codemap_text::js;

use super::args;
use super::args::{Format, Run};
use crate::open::{self, index_in_memory, open_index, open_index_for};
use crate::output::{fail, has_colors, note, print};
use crate::{Location, Project, prepare};

pub(super) fn give(project: &Project, run: &Run, catalog: &Catalog) -> ExitCode {
    let is_json = run.format != Format::Text;
    let ask = || {
        let place = project.find_location()?;
        let config = place.config(&Overrides::default())?;
        Answer::ask(run, &config, &place, catalog).map_err(Refusal)
    };
    match ask() {
        Ok(code) => code,
        Err(reason) => fail(reason, is_json),
    }
}

struct Answer<'a> {
    run: &'a Run,
    config: &'a Config,
    values: &'a Resolved,
    actions: Vec<Action>,
    /// Why there is no number, if there is none.
    not_measured: Option<String>,
    left_out: Option<LeftOut>,
}

impl Answer<'_> {
    fn ask(
        run: &Run,
        config: &Config,
        place: &Location,
        catalog: &Catalog,
    ) -> Result<ExitCode, String> {
        if run.ephemeral {
            // Before all files are read for it.
            sql::check(&run.sql)?;
        }
        let changed_files = run
            .changed_since
            .as_deref()
            .map(|since| files_changed_since(since, config))
            .transpose()?;
        let recipe = run.recipe.as_ref();
        let values = match recipe {
            Some(recipe) => recipe.resolve(&run.params, Some(&config.root))?,
            None => Resolved(Vec::new()),
        };
        let search = run.search.request();
        let question = Question {
            sql: &run.sql,
            recipe,
            values: &values.0,
            changed_files: changed_files.as_ref(),
            search: search.as_ref(),
            ..Question::default()
        };
        let measured = recipe
            .filter(|_| run.position || run.base.is_some())
            .map(|recipe| Measured::new(recipe, &run.params, &config.root, catalog))
            .transpose()?;
        let base_values = match (&measured, &run.base) {
            (Some(measured), Some(base)) => {
                let location = codemap_commits::Location {
                    root: &place.root,
                    state_dir: &place.state_dir,
                    config_file: place.config_file.as_deref(),
                    may_run: true,
                };
                let warn = &mut |line: &str| note(line);
                let prepare = |_: &codemap_commits::Base| prepare_state(config);
                Some(base_values(question, measured, config, location, base, prepare, warn)?)
            }
            _ => None,
        };
        let base_values: Vec<Cell> = base_values.into_iter().map(Cell::Text).collect();
        let measured_sql =
            measured.as_ref().map(|measured| measured.sql(run.position, run.base.is_some()));
        if !run.ephemeral {
            prepare_state(config)?;
        }
        let need = Need {
            reader: "This query",
            churn: sql::reads_churn(&run.sql),
            no_update: !run.auto_index,
        };
        // A position needs all others to compare with.
        let asked = recipe.filter(|_| measured.is_none());
        let asked = asked.map(|recipe| open::Asked { recipe, values: &values });
        let db = match asked {
            _ if run.ephemeral => index_in_memory(config, &need, asked),
            Some(asked) => open_index_for(config, &need, asked),
            None => open_index(config, &need),
        }
        .map_err(|refusal| refusal.0)?;
        let question = Question {
            rows_sql: measured_sql.as_deref().map(|sql| (sql, &*base_values)),
            ..question
        }
        .prepare(&db, config)?;
        let Notices { messages, left_out, not_measured, .. } = question.notices()?;
        let is_measured = not_measured.is_none();
        let actions = recipe.map_or_default(|recipe| recipe.actions_for(&run.params));
        let answer = Answer { run, config, values: &values, actions, not_measured, left_out };
        // For people it's the first line, above the table.
        if run.format != Format::Json {
            answer.note_left_out();
        }
        let has_rows = if let Some(name) = &run.save_baseline {
            let rows = question.rows()?.into_objects();
            // The index is written to, so nobody may read it here.
            drop(db);
            answer.save(name, &rows)?
        } else {
            answer.print(&question)?
        };
        if run.format == Format::Json {
            answer.note_left_out();
        }
        messages.iter().for_each(note);
        if let Some(recipe) = recipe.filter(|_| config.recipe_recency && !run.ephemeral) {
            record(&recipe.id, &config.database);
        }
        Ok(if run.ci && (has_rows || !is_measured) { ExitCode::FAILURE } else { ExitCode::SUCCESS })
    }

    /// Whether there are rows.
    fn print(&self, question: &Prepared) -> Result<bool, String> {
        let run = self.run;
        if let Some(path) = &run.surface {
            let rows = self.write_surface(question, Path::new(path))?;
            return if run.row_keys {
                self.print_with_keys(rows)
            } else {
                self.print_objects(&rows)
            };
        }
        if run.row_keys {
            return self.print_with_keys(question.rows()?.into_objects());
        }
        if let Some(name) = &run.baseline {
            return self.compare(question, name);
        }
        if let Some(by) = run.group_by {
            return self.print_groups(question.rows()?.into_objects(), by);
        }
        if !matches!(run.format, Format::Text | Format::Json) {
            return self.print_objects(&question.rows()?.into_objects());
        }
        let rows = question.rows().and_then(|rows| {
            // Counting findings can fail as the query can.
            let findings = if run.summary { Some(self.count(&rows)?) } else { None };
            Ok((rows, findings))
        });
        let (rows, findings) = rows.map_err(|reason| self.explain(&reason))?;
        match findings {
            Some(findings) => self.print_count(&findings),
            None if run.format == Format::Json => {
                print(rows.to_json());
                self.note_actions(!rows.is_empty() && !rows.has_actions());
            }
            None => print(rows.to_table(has_colors())),
        }
        Ok(!rows.is_empty())
    }

    fn explain(&self, reason: &str) -> String {
        let start = if self.run.format == Format::Text { "Query error: " } else { "" };
        format!("{start}{reason}")
    }

    fn count(&self, rows: &Found) -> Result<Findings, String> {
        match self.run.recipe.as_ref().and_then(|recipe| recipe.group.as_ref()) {
            Some(group) => Findings::in_groups(&rows.clone().into_objects(), group),
            None => Ok(Findings::rows(rows.len())),
        }
    }

    fn print_count(&self, findings: &Findings) {
        let is_measured = self.not_measured.is_none();
        if self.run.format == Format::Json {
            print(js::stringify(&self.shape().count(findings.count)));
        } else {
            print(format!(
                "count: {}",
                if is_measured { &findings.in_words } else { "not measured" }
            ));
        }
    }

    fn print_with_keys(&self, mut rows: Vec<Row>) -> Result<bool, String> {
        let identity = self.run.recipe.as_ref().and_then(|recipe| recipe.identity.as_ref());
        add_row_keys(&mut rows, identity)?;
        self.print_objects(&rows)
    }

    fn print_objects(&self, rows: &[Row]) -> Result<bool, String> {
        let recipe = self.run.recipe.as_ref();
        let name = self.run.format.name();
        format::unusable_rows(name, rows, self.run.ci).iter().for_each(note);
        let has_rows = !rows.is_empty();
        let folder = Folder::of(&self.config.root);
        let text = match self.run.format {
            Format::Json => {
                let is_used = self.shape().needs_actions(rows);
                print(js::stringify(&rows));
                self.note_actions(is_used);
                return Ok(has_rows);
            }
            Format::Text if has_rows => objects_to_table(rows, has_colors()),
            Format::Text => "(no results)".to_owned(),
            Format::Sarif => format::sarif(rows, recipe, &folder),
            Format::Annotations => format::annotations(rows, &folder),
            Format::Codeclimate => format::codeclimate(rows, recipe, &folder),
            Format::Mermaid => format::mermaid(rows, recipe)?,
            Format::Badge => {
                let group = recipe.and_then(|recipe| recipe.group.as_ref());
                let count = Findings::count(rows, group)?.count;
                let count = self.not_measured.is_none().then_some(count);
                if self.run.badge_is_json {
                    format::badge_json(count)
                } else {
                    format::badge(count)
                }
            }
            Format::Diff => format::diff(rows, &self.config.root),
            Format::DiffJson => format::diff_json(rows, &self.config.root),
        };
        // Without a comment, GitHub should see nothing at all.
        if self.run.format != Format::Annotations || !text.is_empty() {
            print(text);
        }
        Ok(has_rows)
    }

    fn shape(&self) -> Shape<'_> {
        let is_measured = self.not_measured.is_none();
        Shape {
            actions: &self.actions,
            left_out: self.left_out.as_ref(),
            is_measured,
            is_summary: self.run.summary,
        }
    }

    fn print_groups(&self, rows: Vec<Row>, by: args::GroupBy) -> Result<bool, String> {
        let recipe = self.run.recipe.as_ref();
        let name = by.name();
        let by = match by {
            args::GroupBy::Owner => GroupBy::Owner,
            args::GroupBy::Directory => GroupBy::Directory,
            args::GroupBy::Package => GroupBy::Package,
        };
        let groups = group_rows(
            rows,
            by,
            &self.config.root,
            recipe.and_then(|recipe| recipe.group.as_ref()),
        )?;
        let is_summary = self.run.summary;
        let is_known = !is_summary || self.not_measured.is_none();
        let has_rows = !groups.is_empty();
        if self.run.format == Format::Json {
            print(js::stringify(&self.shape().groups(by, groups)));
        } else if !has_rows {
            print("(no results)");
        } else if is_summary {
            print(format!("group_by: {name}"));
            for group in groups {
                let count = group.count.to_string();
                print(format!(
                    "  {}: {}",
                    group.key,
                    if is_known { &count } else { "not measured" }
                ));
            }
        } else {
            print(format!("group_by: {name}"));
            let columns = vec!["key".to_owned(), "count".to_owned()];
            let rows = groups.into_iter().map(|group| {
                let count = i64::try_from(group.count).unwrap_or(i64::MAX);
                vec![group.key.into(), count.into()]
            });
            print(Rows { columns, rows: rows.collect() }.to_table(has_colors()));
        }
        Ok(has_rows)
    }

    fn save(&self, name: &str, rows: &[Row]) -> Result<bool, String> {
        if let Some(reason) = &self.not_measured {
            return Err(format!("codemap: baseline \"{name}\" not saved. {reason}"));
        }
        let commit = git::head(&self.config.root);
        let baseline = Baseline {
            name: name.to_owned(),
            recipe_id: self.run.recipe.as_ref().map(|recipe| recipe.id.clone()),
            row_count: rows.len(),
            git_ref: Some(commit).filter(|commit| !commit.is_empty()),
            created_at: now(),
        };
        codemap_db::open(&self.config.database)
            .and_then(|db| save_baseline(&db, &baseline, &self.run.sql, rows))
            .map_err(|error| errors::message(&error))?;
        let Baseline { row_count, git_ref, .. } = &baseline;
        if self.run.format == Format::Json {
            print(js::stringify(&baseline.saved()));
        } else {
            let commit = git_ref.as_ref().map(|commit| format!(" @ {}", &commit[..8]));
            print(format!(
                "Saved baseline \"{name}\" ({row_count} rows{}).",
                commit.unwrap_or_default()
            ));
        }
        Ok(*row_count > 0)
    }

    fn compare(&self, question: &Prepared, name: &str) -> Result<bool, String> {
        let now = question.rows()?.into_objects();
        let recipe = self.run.recipe.as_ref();
        let (baseline, Difference { added, removed }) =
            compare_with_baseline(question.db(), name, &now, recipe)?;
        let is_measured = self.not_measured.is_none();
        let (more, less, count) = (added.len(), removed.len(), now.len());
        if self.run.format == Format::Json {
            let difference = Difference { added, removed };
            print(js::stringify(&self.shape().comparison(&baseline, difference, count)));
            return Ok(count > 0);
        }
        let saved = format!("baseline \"{name}\": {} rows", baseline.row_count);
        if !is_measured {
            print(format!("{saved} → not measured"));
            return Ok(count > 0);
        }
        print(format!("{saved} → {count} rows  (+{more} / -{less})"));
        if !self.run.summary {
            for (what, sign, rows) in [("added", '+', &added), ("removed", '-', &removed)] {
                if !rows.is_empty() {
                    print(format!("\n  {what} ({sign}{}):", rows.len()));
                    print(objects_to_table(rows, has_colors()));
                }
            }
            if more + less == 0 {
                print("  no diff.");
            }
        }
        Ok(count > 0)
    }

    fn write_surface(&self, question: &Prepared, path: &Path) -> Result<Vec<Row>, String> {
        let rows = question.rows()?.into_objects();
        let recipe = self.run.recipe.as_ref();
        let params = recipe.map_or_default(|recipe| params_as_text(recipe.params(), self.values));
        let asked =
            Asked { recipe: recipe.map(|recipe| &*recipe.id), sql: &self.run.sql, params: &params };
        let commit = git::head(&self.config.root);
        let content = surface(question.db(), &asked, recipe, &rows, &commit)?;
        write_surface(path, &content).map_err(|error| format!("{}: {error}", path.display()))?;
        note(format!(
            "Wrote decision surface {} ({} row(s), surface version {}).",
            path.display(),
            rows.len(),
            content.version
        ));
        Ok(rows)
    }

    /// What to do with the rows goes to stderr, once, because the answer is a
    /// list of rows and nothing else.
    fn note_actions(&self, is_used: bool) {
        if is_used && !self.actions.is_empty() {
            note(format!("@codemap/actions {}", js::stringify(&self.actions)));
        }
    }

    /// Without it, a short list would look like all there is. An answer that is
    /// an object has it inside.
    fn note_left_out(&self) {
        let Some(left_out) = &self.left_out else { return };
        let run = self.run;
        let is_object = run.summary || run.group_by.is_some() || run.baseline.is_some();
        if run.format != Format::Json {
            note(left_out.in_words());
        } else if !is_object {
            note(format!("@codemap/left-out {}", js::stringify(left_out)));
        }
    }
}

/// Only when nothing is left to refuse: a query that is refused leaves no folder.
fn prepare_state(config: &Config) -> Result<(), String> {
    prepare(&config.state_dir).map_err(|Refusal(reason)| reason)
}

/// Remembers that the recipe ran. Nobody misses it if that fails.
fn record(recipe: &str, database: &Path) {
    let recorded = codemap_db::open(database).and_then(|mut db| record_run(&mut db, recipe));
    if let Err(error) = recorded {
        note(format!("[recency] write failed: {}", errors::message(&error)));
    }
}

/// Milliseconds since 1970.
fn now() -> i64 {
    let passed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
    i64::try_from(passed.as_millis()).unwrap_or(i64::MAX)
}
