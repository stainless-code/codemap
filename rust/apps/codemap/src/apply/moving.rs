//! `codemap move`: gives a file a new place.

use std::fmt::Write as _;
use std::process::ExitCode;

use codemap_edits::{Mode, MoveAnswer, MoveRequest, Problem, move_files};
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths};
use codemap_text::js;

use super::{ask, can_ask};
use crate::Project;
use crate::open::open_index;
use crate::output::{fail, note, print};

const HELP: &str = include_str!("move-help.txt");

#[derive(Debug, Default, PartialEq, Eq)]
struct Options {
    from: String,
    to: String,
    is_dry_run: bool,
    is_agreed: bool,
    is_json: bool,
}

fn refuse(message: impl std::fmt::Display) -> Refusal {
    Refusal(format!("codemap move: {message}"))
}

fn read(args: &[String]) -> Result<Options, Refusal> {
    let mut options = Options::default();
    let mut paths = Vec::new();
    for arg in args {
        match &**arg {
            "--dry-run" => options.is_dry_run = true,
            "--yes" => options.is_agreed = true,
            "--json" => options.is_json = true,
            arg if arg.starts_with('-') => {
                return Err(refuse(format!(
                    "unknown option \"{arg}\". Run `codemap move --help` for usage."
                )));
            }
            arg => paths.push(arg.to_owned()),
        }
    }
    if options.is_dry_run && options.is_agreed {
        return Err(refuse("--dry-run and --yes are mutually exclusive."));
    }
    let [from, to] = paths.try_into().map_err(|paths: Vec<String>| match paths.get(2) {
        Some(extra) => refuse(format!("unexpected argument \"{extra}\".")),
        None => refuse("requires <path> and <new path>."),
    })?;
    Ok(Options { from, to, ..options })
}

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let args = &project.args.rest[1..];
    if args.iter().any(|arg| matches!(&**arg, "--help" | "-h")) {
        print(HELP);
        return Ok(ExitCode::SUCCESS);
    }
    let mut options = read(args)?;
    let typed = TypedPaths::new(&project.root);
    let is_into_folder = options.to.ends_with(['/', std::path::MAIN_SEPARATOR]);
    options.from = typed.in_project(&options.from);
    options.to = typed.in_project(&options.to);
    if is_into_folder && !options.to.ends_with('/') {
        options.to.push('/');
    }
    Ok(match run_move(project, &options) {
        Ok(Some(answer)) => {
            if options.is_json {
                print(js::stringify(&answer));
            } else {
                print(describe(&answer));
            }
            if answer.conflicts.is_empty() { ExitCode::SUCCESS } else { ExitCode::FAILURE }
        }
        Ok(None) => ExitCode::SUCCESS,
        Err(problem) => fail(problem, options.is_json),
    })
}

/// Nothing if the person said no.
fn run_move(project: &Project, options: &Options) -> Result<Option<MoveAnswer>, Problem> {
    let config = project.config(&Overrides::default())?;
    let need = Need { reader: "This move", churn: false, no_update: false };
    let mut request =
        MoveRequest { config: &config, from: &options.from, to: &options.to, mode: Mode::DryRun };
    let open = || open_index(&config, &need);
    if !options.is_agreed {
        let preview = move_files(&open()?, &request)?;
        if options.is_dry_run || !can_ask() {
            return Ok(Some(preview));
        }
        note(describe(&preview));
        if !ask()? {
            print("move: nothing was changed.");
            return Ok(None);
        }
    }
    request.mode = Mode::Apply;
    move_files(&open()?, &request).map(Some)
}

fn describe(answer: &MoveAnswer) -> String {
    let mut text = String::new();
    let summary = &answer.summary;
    if !answer.conflicts.is_empty() {
        text += "move: nothing was changed, because files changed in the meantime:\n";
        for conflict in &answer.conflicts {
            let (path, reason) = (&conflict.file_path, conflict.reason.text());
            _ = writeln!(text, "  - {path}:{} ({reason})", conflict.line_start);
        }
        return js::trim_end(&text).to_owned();
    }
    let is_done = answer.mode == Mode::Apply;
    for file in &answer.moved {
        let verb = if is_done { "moved" } else { "would move" };
        _ = writeln!(text, "move: {verb} {} to {}", file.from, file.to);
    }
    let names = js::counted(summary.names_changed, "import");
    let files = js::counted(summary.files_changed, "file");
    let verb = if is_done { "corrected" } else { "would correct" };
    _ = writeln!(text, "move: {verb} {names} in {files}");
    for name in &answer.changed {
        let (path, line) = (&name.file_path, name.line_start);
        _ = writeln!(text, "  - {path}:{line} {} -> {}", name.before, name.after);
    }
    if summary.left_alone == 0 {
        text += "move: nothing is left to check by hand.\n";
    } else {
        let places = js::counted(summary.left_alone, "place");
        _ = writeln!(text, "move: {places} left alone, to check by hand:");
        for place in &answer.left_alone {
            let (path, line) = (&place.file_path, place.line_start);
            _ = writeln!(text, "  - {path}:{line} {} ({})", place.text, place.reason);
        }
    }
    if !is_done {
        text += "Nothing was written. Add --yes to do it.\n";
    }
    js::trim_end(&text).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_line(line: &str) -> Result<Options, String> {
        read(&line.split(' ').map(str::to_owned).collect::<Vec<_>>()).map_err(|refusal| refusal.0)
    }

    #[test]
    fn reads_two_paths_and_the_options() {
        let options = read_line("a.ts --json b.ts --yes").unwrap();
        assert_eq!((&*options.from, &*options.to), ("a.ts", "b.ts"));
        assert!(options.is_json && options.is_agreed && !options.is_dry_run);
    }

    #[test]
    fn says_what_is_wrong() {
        for (line, problem) in [
            ("a", "requires <path> and <new path>."),
            ("a b c", "unexpected argument \"c\"."),
            ("a b --yes --dry-run", "--dry-run and --yes are mutually exclusive."),
            ("a b --force", "unknown option \"--force\". Run `codemap move --help` for usage."),
        ] {
            assert_eq!(read_line(line).unwrap_err(), format!("codemap move: {problem}"), "{line}");
        }
    }
}
