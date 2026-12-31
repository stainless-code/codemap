//! `codemap file`

use std::process::ExitCode;

use codemap_answers::errors;
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths, paths};
use codemap_search::file::{self, FileAnswer};
use codemap_text::js;

use crate::Project;
use crate::open::open_index;
use crate::output::{fail, print};

const HELP: &str = include_str!("help/file.txt");

struct Request<'a> {
    path: &'a str,
    is_compact: bool,
}

/// It always answers in JSON.
pub(crate) fn run(project: &Project) -> ExitCode {
    let request = match read(&project.args.rest[1..]) {
        Ok(Some(request)) => request,
        Ok(None) => {
            print(HELP);
            return ExitCode::SUCCESS;
        }
        Err(refusal) => return fail(refusal, true),
    };
    match answer(project, request.path) {
        Ok(file) if request.is_compact => print(js::stringify(&file)),
        Ok(file) => print(js::stringify_pretty(&file)),
        Err(refusal) => return fail(refusal, true),
    }
    ExitCode::SUCCESS
}

/// Nothing if someone asks for help.
fn read(rest: &[String]) -> Result<Option<Request<'_>>, Refusal> {
    let refuse = |reason: String| Err(Refusal(format!("codemap file: {reason}")));
    let (mut path, mut is_compact) = (None, false);
    for arg in rest {
        match &**arg {
            "--help" | "-h" => return Ok(None),
            "--compact" => is_compact = true,
            option if option.starts_with('-') => {
                return refuse(format!(
                    "unknown option \"{option}\". Run codemap file --help for usage."
                ));
            }
            extra if path.is_some() => {
                return refuse(format!(
                    "unexpected extra argument \"{extra}\". Pass exactly one path."
                ));
            }
            only => path = Some(only),
        }
    }
    match path {
        Some(path) => Ok(Some(Request { path, is_compact })),
        None => refuse("missing <path>. Run codemap file --help for usage.".to_owned()),
    }
}

fn answer(project: &Project, typed: &str) -> Result<FileAnswer, Refusal> {
    let config = project.config(&Overrides::default())?;
    let need = Need { reader: "codemap file", churn: false, no_update: false };
    let db = open_index(&config, &need)?;
    let path = TypedPaths::new(&project.root).in_project(typed);
    let path = paths::in_project(&config.root, &path);
    let failed = |error| Refusal(errors::message(&error));
    match file::describe(&db, &path).map_err(failed)? {
        Some(answer) => Ok(answer),
        None => Err(Refusal(file::why_none(&db, &path, typed).map_err(failed)?)),
    }
}
