//! `codemap apply` and `codemap rename`: change files.

mod args;
mod print;
mod recipes;
mod rename;

use std::fs;
use std::io::{self, BufRead, IsTerminal, Read, Write};
use std::process::ExitCode;

use codemap_db::rusqlite::Connection;
use codemap_edits::{
    Answer, Consent, Mode, Problem, Recipe, Request, StoppedBy, apply_recipe, apply_rows,
    apply_until_empty, commit, read_rows,
};
use codemap_index::run_full;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal};
use codemap_text::js;

use crate::Project;
use crate::open::open_index;
use crate::output::{fail, note, print};
use args::{Options, Source};

const HELP: &str = include_str!("help.txt");
const RENAME_HELP: &str = include_str!("rename-help.txt");
const READER: &str = "This apply";

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let (command, args) = project.args.rest.split_first().expect("the command itself");
    let is_rename = command == "rename";
    if args.iter().any(|arg| matches!(&**arg, "--help" | "-h")) {
        print(if is_rename { RENAME_HELP } else { HELP });
        return Ok(ExitCode::SUCCESS);
    }
    let options = if is_rename { rename::read(args)? } else { args::read(args)? };
    let config = project.config(&Overrides::default())?;
    let done = match &options.source {
        Source::Recipe(id) => run_recipe(&config, &options, id),
        Source::Rows(path) => run_rows(project, &config, &options, path),
    };
    Ok(match done {
        Ok(Some(answer)) => show(&answer, &options),
        Ok(None) => ExitCode::SUCCESS,
        Err(problem) => fail(problem, options.is_json),
    })
}

fn show(answer: &Answer, options: &Options) -> ExitCode {
    if options.is_json {
        print(serde_json::to_string(answer).expect("an answer is plain data"));
    } else {
        print(print::describe(answer, name_of(options), options.is_dry_run));
    }
    let is_done = answer.conflicts.is_empty() && answer.terminated_by != Some(StoppedBy::Cap);
    if is_done { ExitCode::SUCCESS } else { ExitCode::FAILURE }
}

fn name_of(options: &Options) -> &str {
    match &options.source {
        Source::Recipe(id) => id,
        Source::Rows(_) => "--rows",
    }
}

fn mode_of(options: &Options) -> Mode {
    if options.is_dry_run { Mode::DryRun } else { Mode::Apply }
}

fn can_ask() -> bool {
    io::stdin().is_terminal() && io::stderr().is_terminal()
}

fn refuse<T>(message: &str) -> Result<T, Problem> {
    Err(Problem::Refused(format!("codemap apply: {message}")))
}

/// Nothing if the person said no.
fn run_recipe(config: &Config, options: &Options, id: &str) -> Result<Option<Answer>, Problem> {
    let recipe = recipes::load(config, id)?;
    let values = recipe.values(id, &options.params)?;
    let is_settled = options.is_dry_run || options.is_agreed;
    if !is_settled && !can_ask() {
        return refuse(
            "this verb writes files. Pass --yes for non-interactive runs, or --dry-run for preview.",
        );
    }
    let mut request = Request {
        config,
        recipe: Recipe {
            id,
            sql: &recipe.sql,
            is_bundled: recipe.is_bundled,
            auto_fixable: recipe.auto_fixable,
        },
        values: &values,
        mode: mode_of(options),
        consent: if options.is_agreed { Consent::Option } else { Consent::None },
        is_forced: options.is_forced,
        commits: options.commit.is_some(),
    };
    if !is_settled {
        let index = open_index(config, READER, true)?;
        let preview = codemap_edits::preview_recipe(&index.db, &request)?;
        if !preview.conflicts.is_empty() || preview.files.is_empty() {
            return Ok(Some(preview));
        }
        note(print::question(&preview, id));
        if !ask()? {
            if options.is_json {
                return Ok(Some(preview));
            }
            print(format!("apply {id}: aborted by user; no files written."));
            return Ok(None);
        }
        request.consent = Consent::Person;
    }
    let answer = if options.until_empty {
        apply_until_empty(&request, options.max_passes, &mut |changed| reopen(config, changed))?
    } else {
        apply_recipe(&open_index(config, READER, true)?.db, &request)?
    };
    if let Some(message) = &options.commit {
        commit(&config.root, message, &answer)?;
    }
    Ok(Some(answer))
}

/// This version can't update an index yet, so it makes a new one.
fn reopen(config: &Config, changed: &[String]) -> Result<Connection, Problem> {
    if !changed.is_empty() {
        run_full(config, false, &mut |_| {})
            .map_err(|problem| Problem::Refused(problem.to_string()))?;
    }
    Ok(open_index(config, READER, true)?.db)
}

fn ask() -> Result<bool, Problem> {
    let read = || {
        let mut stderr = io::stderr();
        write!(stderr, "Proceed? [y/N] ")?;
        stderr.flush()?;
        let mut answer = String::new();
        io::stdin().lock().read_line(&mut answer)?;
        io::Result::Ok(answer)
    };
    let answer = read().map_err(|error| Problem::Refused(format!("codemap apply: {error}")))?;
    Ok(matches!(&*js::trim(&answer).to_ascii_lowercase(), "y" | "yes"))
}

fn run_rows(
    project: &Project,
    config: &Config,
    options: &Options,
    path: &str,
) -> Result<Option<Answer>, Problem> {
    let text = read_input(project, path)?;
    let Ok(rows) = serde_json::from_str::<serde_json::Value>(&text) else {
        return refuse("--rows input is not valid JSON.");
    };
    if !rows.is_array() {
        return refuse("--rows JSON must be an array.");
    }
    if !(options.is_dry_run || options.is_agreed || can_ask()) {
        return refuse("pass --yes for non-interactive --rows apply.");
    }
    let rows = read_rows(rows)?;
    let has_index = config.database.exists();
    let index = has_index.then(|| open_index(config, READER, true)).transpose()?;
    let db = index.as_ref().map(|index| &index.db);
    apply_rows(db, &config.root, &rows, mode_of(options)).map(Some)
}

fn read_input(project: &Project, path: &str) -> Result<String, Problem> {
    let is_stdin = path == "-";
    let read = if is_stdin {
        let mut bytes = Vec::new();
        io::stdin().lock().read_to_end(&mut bytes).map(|_| bytes)
    } else {
        fs::read(project.to_open(path))
    };
    let name = if is_stdin { "stdin" } else { path };
    let bytes =
        read.map_err(|error| Problem::Refused(format!("codemap apply: --rows {name}: {error}")))?;
    String::from_utf8(bytes).or_else(|_| refuse(&format!("--rows {name} is not valid UTF-8.")))
}
