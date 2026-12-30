//! `codemap pr-comment <report>...`: one comment for a pull request.

use std::io::{self, IsTerminal, Read};
use std::process::ExitCode;
use std::{fs, path::Path};

use codemap_changes::pr_comment::{Comment, render};
use codemap_project::{Refusal, TypedPaths};
use codemap_text::js;
use serde_json::Value;

use crate::Project;
use crate::output::{fail, print};

const USAGE: &str = include_str!("help/pr-comment.txt");

pub(crate) fn run(project: &Project) -> ExitCode {
    let args = &project.args.rest[1..];
    if args.iter().any(|arg| arg == "--help" || arg == "-h") {
        print(USAGE);
        return ExitCode::SUCCESS;
    }
    let is_json = args.iter().any(|arg| arg == "--json");
    match answer(args, &TypedPaths::new(&project.root)) {
        Ok(comment) if is_json => print(js::stringify(&comment)),
        Ok(comment) => print(comment.markdown),
        Err(refusal) if is_json => return fail(refusal, true),
        Err(refusal) => return fail(format!("codemap pr-comment: {refusal}"), false),
    }
    ExitCode::SUCCESS
}

fn answer(args: &[String], typed: &TypedPaths) -> Result<Comment, Refusal> {
    let mut paths = Vec::new();
    let mut left = args.iter();
    while let Some(arg) = left.next() {
        match &**arg {
            "--json" => {}
            "--" => paths.extend(left.by_ref()),
            option if option.starts_with('-') && option != "-" => {
                return Err(Refusal(format!(
                    "unknown option \"{option}\". See `codemap pr-comment --help`."
                )));
            }
            _ => paths.push(arg),
        }
    }
    if paths.is_empty() {
        return Err(Refusal("name at least one report, or - for stdin.".to_owned()));
    }
    let reports: Vec<Value> =
        paths.into_iter().map(|path| read(path, typed)).collect::<Result<_, _>>()?;
    render(reports)
}

fn read(path: &str, typed: &TypedPaths) -> Result<Value, Refusal> {
    let (name, bytes) = if path == "-" {
        ("stdin", read_stdin()?)
    } else {
        let unreadable = |error| Refusal(format!("{path} can't be read: {error}"));
        (path, fs::read(Path::new(&typed.to_open(path))).map_err(unreadable)?)
    };
    serde_json::from_str(&String::from_utf8_lossy(&bytes))
        .map_err(|error| Refusal(format!("{name} isn't valid JSON: {error}")))
}

fn read_stdin() -> Result<Vec<u8>, Refusal> {
    let mut stdin = io::stdin();
    if stdin.is_terminal() {
        let reason = "- reads a report from stdin, but nothing is piped to it.";
        return Err(Refusal(reason.to_owned()));
    }
    let mut bytes = Vec::new();
    stdin
        .read_to_end(&mut bytes)
        .map_err(|error| Refusal(format!("stdin can't be read: {error}")))?;
    Ok(bytes)
}
