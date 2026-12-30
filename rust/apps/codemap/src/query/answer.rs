//! Runs one query and prints its answer in the form that somebody wants.

use std::path::Path;
use std::process::ExitCode;
use std::time::SystemTime;

use codemap_answers::{Row, Rows, errors, objects_to_table, sql};
use codemap_db::rusqlite::Connection;
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Config, git};
use codemap_query::signals::{Asked, params_as_text};
use codemap_query::{
    Baseline, Difference, Findings, Notices, Question, add_row_keys, compare_with_baseline,
    files_changed_since, format, group_rows, save_baseline, surface, write_surface,
};
use codemap_recipes::{Action, Resolved, record_run};
use codemap_text::js;
use serde_json::{Value, json};

use super::args::{Format, GroupBy, Run};
use super::not_yet;
use crate::Project;
use crate::open::open_index;
use crate::output::{fail, has_colors, note, print};

pub(super) fn give(project: &Project, run: &Run) -> ExitCode {
    let is_json = run.format != Format::Text;
    let answer = project
        .config(&Overrides::default())
        .map_err(|refusal| refusal.0)
        .and_then(|config| Answer::ask(run, &config));
    match answer {
        Ok(code) => code,
        Err(reason) => fail(reason, is_json),
    }
}

/// An option that this version can't do yet.
fn missing(run: &Run) -> Option<&'static str> {
    let options = [
        ("--text", !run.search.texts.is_empty()),
        ("--ephemeral", run.ephemeral),
        ("--position", run.position),
        ("--base", run.base.is_some()),
        ("--format diff", matches!(run.format, Format::Diff | Format::DiffJson)),
    ];
    options.into_iter().find(|(_, is_asked)| *is_asked).map(|(name, _)| name)
}

struct Answer<'a> {
    run: &'a Run,
    config: &'a Config,
    question: Question<'a>,
    values: &'a Resolved,
    actions: Vec<Action>,
    /// Why there is no number, if there is none.
    not_measured: Option<String>,
}

impl Answer<'_> {
    fn ask(run: &Run, config: &Config) -> Result<ExitCode, String> {
        if let Some(option) = missing(run) {
            return Err(not_yet(option).0);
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
        let need = Need {
            reader: "This query",
            churn: sql::reads_churn(&run.sql),
            no_update: !run.auto_index,
        };
        let db = open_index(config, &need).map_err(|refusal| refusal.0)?;
        let question = Question {
            sql: &run.sql,
            recipe,
            values: &values.0,
            changed_files: changed_files.as_ref(),
        };
        let Notices { messages, not_measured } = question.notices(&db, config, &[])?;
        let is_measured = not_measured.is_none();
        let actions = recipe.map_or_default(|recipe| recipe.actions_for(&run.params));
        let answer = Answer { run, config, question, values: &values, actions, not_measured };
        let has_rows = answer.print(db)?;
        messages.iter().for_each(note);
        if let Some(recipe) = recipe.filter(|_| config.recipe_recency) {
            record(&recipe.id, &config.database);
        }
        Ok(if run.ci && (has_rows || !is_measured) { ExitCode::FAILURE } else { ExitCode::SUCCESS })
    }

    /// Whether there are rows.
    fn print(&self, db: Connection) -> Result<bool, String> {
        let run = self.run;
        if let Some(path) = &run.surface {
            let rows = self.write_surface(&db, Path::new(path))?;
            return if run.row_keys {
                self.print_with_keys(rows)
            } else {
                self.print_objects(rows)
            };
        }
        if run.row_keys {
            return self.print_with_keys(self.objects(&db)?);
        }
        if let Some(name) = &run.save_baseline {
            let rows = self.objects(&db)?;
            // The index is written to, so nobody may read it here.
            drop(db);
            return self.save(name, rows);
        }
        if let Some(name) = &run.baseline {
            return self.compare(&db, name);
        }
        if let Some(by) = run.group_by {
            return self.print_groups(self.objects(&db)?, by);
        }
        if !matches!(run.format, Format::Text | Format::Json) {
            return self.print_objects(self.objects(&db)?);
        }
        let rows = self.question.rows(&db, self.config).and_then(|rows| {
            // Counting findings can fail as the query can.
            let findings = if run.summary { Some(self.count(&rows)?) } else { None };
            Ok((rows, findings))
        });
        let (rows, findings) = rows.map_err(|reason| self.explain(&reason))?;
        match findings {
            Some(findings) => self.print_count(&findings),
            None if run.format == Format::Json => {
                print(rows.to_json());
                let has_own = rows.columns.iter().any(|column| column == "actions");
                self.note_actions(!rows.rows.is_empty() && !has_own);
            }
            None => print(rows.to_table(has_colors())),
        }
        Ok(!rows.rows.is_empty())
    }

    fn objects(&self, db: &Connection) -> Result<Vec<Row>, String> {
        self.question.rows(db, self.config).map(|rows| rows.to_objects())
    }

    fn explain(&self, reason: &str) -> String {
        let start = if self.run.format == Format::Text { "Query error: " } else { "" };
        format!("{start}{reason}")
    }

    fn count(&self, rows: &Rows) -> Result<Findings, String> {
        match self.run.recipe.as_ref().and_then(|recipe| recipe.group.as_ref()) {
            Some(group) => Findings::in_groups(&rows.to_objects(), group),
            None => Ok(Findings::rows(rows.rows.len())),
        }
    }

    fn print_count(&self, findings: &Findings) {
        let is_measured = self.not_measured.is_none();
        if self.run.format == Format::Json {
            print(json!({ "count": is_measured.then_some(findings.count) }));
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
        self.print_objects(rows)
    }

    fn print_objects(&self, rows: Vec<Row>) -> Result<bool, String> {
        let recipe = self.run.recipe.as_ref();
        let name = self.run.format.name();
        format::unusable_rows(name, &rows, self.run.ci).iter().for_each(note);
        let has_rows = !rows.is_empty();
        let text = match self.run.format {
            Format::Json => {
                let is_used = self.has_use(&rows);
                print(js::stringify(&rows.into_iter().collect()));
                self.note_actions(is_used);
                return Ok(has_rows);
            }
            Format::Text if has_rows => objects_to_table(&rows, has_colors()),
            Format::Text => "(no results)".to_owned(),
            Format::Sarif => format::sarif(&rows, recipe),
            Format::Annotations => format::annotations(&rows),
            Format::Codeclimate => format::codeclimate(&rows, recipe),
            Format::Mermaid => format::mermaid(&rows, recipe)?,
            Format::Badge => {
                let group = recipe.and_then(|recipe| recipe.group.as_ref());
                let count = Findings::count(&rows, group)?.count;
                let count = self.not_measured.is_none().then_some(count);
                if self.run.badge_is_json {
                    format::badge_json(count)
                } else {
                    format::badge(count)
                }
            }
            Format::Diff | Format::DiffJson => return Err(not_yet("--format diff").0),
        };
        // Without a comment, GitHub should see nothing at all.
        if self.run.format != Format::Annotations || !text.is_empty() {
            print(text);
        }
        Ok(has_rows)
    }

    fn print_groups(&self, rows: Vec<Row>, by: GroupBy) -> Result<bool, String> {
        let recipe = self.run.recipe.as_ref();
        let is_used = self.has_use(&rows);
        let groups = group_rows(
            rows,
            match by {
                GroupBy::Owner => codemap_query::GroupBy::Owner,
                GroupBy::Directory => codemap_query::GroupBy::Directory,
                GroupBy::Package => codemap_query::GroupBy::Package,
            },
            &self.config.root,
            recipe.and_then(|recipe| recipe.group.as_ref()),
        )?;
        let is_summary = self.run.summary;
        let is_known = !is_summary || self.not_measured.is_none();
        let has_rows = !groups.is_empty();
        if self.run.format == Format::Json {
            let mut answer = json!({ "group_by": by.name() });
            if !is_summary && is_used {
                answer["actions"] = json!(self.actions);
            }
            let groups = groups.into_iter().map(|group| {
                let mut entry =
                    json!({ "key": group.key, "count": is_known.then_some(group.count) });
                if !is_summary {
                    entry["rows"] = group.rows.into_iter().collect();
                }
                entry
            });
            answer["groups"] = groups.collect();
            print(js::stringify(&answer));
        } else if !has_rows {
            print("(no results)");
        } else if is_summary {
            print(format!("group_by: {}", by.name()));
            for group in groups {
                let count = group.count.to_string();
                print(format!(
                    "  {}: {}",
                    group.key,
                    if is_known { &count } else { "not measured" }
                ));
            }
        } else {
            print(format!("group_by: {}", by.name()));
            let columns = vec!["key".to_owned(), "count".to_owned()];
            let rows = groups.into_iter().map(|group| {
                let count = i64::try_from(group.count).unwrap_or(i64::MAX);
                vec![group.key.into(), count.into()]
            });
            print(Rows { columns, rows: rows.collect() }.to_table(has_colors()));
        }
        Ok(has_rows)
    }

    fn save(&self, name: &str, rows: Vec<Row>) -> Result<bool, String> {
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
        let Baseline { recipe_id, row_count, git_ref, created_at, .. } = &baseline;
        if self.run.format == Format::Json {
            print(json!({
                "saved": name,
                "recipe_id": recipe_id,
                "row_count": row_count,
                "git_ref": git_ref,
                "created_at": created_at,
            }));
        } else {
            let commit = git_ref.as_ref().map(|commit| format!(" @ {}", &commit[..8]));
            print(format!(
                "Saved baseline \"{name}\" ({row_count} rows{}).",
                commit.unwrap_or_default()
            ));
        }
        Ok(*row_count > 0)
    }

    fn compare(&self, db: &Connection, name: &str) -> Result<bool, String> {
        let now = self.objects(db)?;
        let recipe = self.run.recipe.as_ref();
        let (baseline, Difference { added, removed }) =
            compare_with_baseline(db, name, &now, recipe)?;
        let is_measured = self.not_measured.is_none();
        let (more, less, count) = (added.len(), removed.len(), now.len());
        if self.run.format == Format::Json {
            let mut answer = json!({
                "baseline": baseline,
                "current_row_count": is_measured.then_some(count),
            });
            let is_used = self.has_use(&added);
            if !is_measured || self.run.summary {
                answer["added"] = is_measured.then_some(more).into();
                answer["removed"] = is_measured.then_some(less).into();
            } else {
                if is_used {
                    answer["actions"] = json!(self.actions);
                }
                answer["added"] = added.into_iter().collect();
                answer["removed"] = removed.into_iter().collect();
            }
            print(js::stringify(&answer));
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

    fn write_surface(&self, db: &Connection, path: &Path) -> Result<Vec<Row>, String> {
        let rows = self.objects(db)?;
        let recipe = self.run.recipe.as_ref();
        let params = recipe.map_or_default(|recipe| params_as_text(recipe.params(), self.values));
        let asked =
            Asked { recipe: recipe.map(|recipe| &*recipe.id), sql: &self.run.sql, params: &params };
        let content: Value = surface(db, &asked, recipe, &rows, &git::head(&self.config.root))?;
        write_surface(path, &content).map_err(|error| format!("{}: {error}", path.display()))?;
        note(format!(
            "Wrote decision surface {} ({} row(s), surface version {}).",
            path.display(),
            rows.len(),
            content["version"]
        ));
        Ok(rows)
    }

    /// Whether the actions are of use: a row that has its own needs no others.
    fn has_use(&self, rows: &[Row]) -> bool {
        !self.actions.is_empty() && rows.iter().any(|row| !row.contains_key("actions"))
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
