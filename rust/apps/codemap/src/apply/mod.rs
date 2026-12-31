//! `codemap apply` and `codemap rename`: change files.

mod args;
mod moving;
mod print;
mod rename;

use std::fs;
use std::io::{self, BufRead, IsTerminal, Read, Write};
use std::process::ExitCode;

use codemap_db::rusqlite::Connection;
use codemap_edits::{
    Answer, Consent, Mode, Problem, Recipe, Request, StoppedBy, apply_recipe, apply_rows,
    apply_until_empty, commit, read_rows,
};
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, TypedPaths};
use codemap_recipes::{Action, Catalog, read_typed};
use codemap_text::js;

use crate::Project;
use crate::open::open_index;
use crate::output::{fail, note, print};
use args::{Options, Source};

const HELP: &str = include_str!("help.txt");
const RENAME_HELP: &str = include_str!("rename-help.txt");
const READER: &str = "This apply";

pub(crate) use moving::run as run_move;

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let (command, args) = project.args.rest.split_first().expect("the command itself");
    let is_rename = command == "rename";
    if args.iter().any(|arg| matches!(&**arg, "--help" | "-h")) {
        print(if is_rename { RENAME_HELP } else { HELP });
        return Ok(ExitCode::SUCCESS);
    }
    let mut options = if is_rename { rename::read(args)? } else { args::read(args)? };
    read_typed(&mut options.params, &TypedPaths::new(&project.root));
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
        print(js::stringify(answer));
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
    let catalog = Catalog::load(&config.state_dir);
    catalog.notes(Some(id)).iter().for_each(note);
    let Some(recipe) = catalog.find(id) else {
        return Err(Problem::Refused(catalog.unknown(id, "codemap apply")));
    };
    let values =
        recipe.resolve_edits(&options.params, Some(&config.root)).map_err(Problem::Refused)?.0;
    let actions = recipe.actions.as_ref().filter(|actions| !actions.is_empty());
    let is_fixable = |action: &Action| action.get("auto_fixable") == Some(&true.into());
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
            is_bundled: !recipe.is_own,
            auto_fixable: actions.map(|actions| actions.iter().any(is_fixable)),
        },
        values: &values,
        mode: mode_of(options),
        consent: if options.is_agreed { Consent::Option } else { Consent::None },
        is_forced: options.is_forced,
        commits: options.commit.is_some(),
    };
    if !is_settled {
        let db = open(config)?;
        let preview = codemap_edits::preview_recipe(&db, &request)?;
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
        apply_until_empty(&request, options.max_passes, &mut |_| open(config))?
    } else {
        apply_recipe(&open(config)?, &request)?
    };
    if let Some(message) = &options.commit {
        commit(&config.root, message, &answer)?;
    }
    Ok(Some(answer))
}

/// With what the files say now, so also after each pass.
fn open(config: &Config) -> Result<Connection, Problem> {
    let need = Need { reader: READER, churn: false, no_update: false };
    Ok(open_index(config, &need)?)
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
    let db = has_index.then(|| open(config)).transpose()?;
    apply_rows(db.as_ref(), &config.root, &rows, mode_of(options)).map(Some)
}

fn read_input(project: &Project, path: &str) -> Result<String, Problem> {
    let is_stdin = path == "-";
    let read = if is_stdin {
        let mut bytes = Vec::new();
        io::stdin().lock().read_to_end(&mut bytes).map(|_| bytes)
    } else {
        fs::read(TypedPaths::new(&project.root).to_open(path))
    };
    let name = if is_stdin { "stdin" } else { path };
    let bytes =
        read.map_err(|error| Problem::Refused(format!("codemap apply: --rows {name}: {error}")))?;
    String::from_utf8(bytes).or_else(|_| refuse(&format!("--rows {name} is not valid UTF-8.")))
}
