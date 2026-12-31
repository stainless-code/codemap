//! `codemap move`: gives a file, a folder or a declaration a new place.

use std::fmt::Write as _;
use std::process::ExitCode;

use codemap_edits::{LeftAlone, Mode, MoveAnswer, MoveRequest, Problem, commit_move, move_files};
use codemap_index::Need;
use codemap_project::config::Overrides;
use codemap_project::{Refusal, TypedPaths};
use codemap_text::js;
use rustc_hash::FxHashMap;

use super::{ask, can_ask};
use crate::Project;
use crate::open::open_index;
use crate::output::{fail, note, print};

/// With `--json` there are all.
const MOST_PLACES: usize = 20;

const HELP: &str = include_str!("move-help.txt");

#[expect(clippy::struct_excessive_bools, reason = "each one is an option of its own")]
#[derive(Debug, Default, PartialEq, Eq)]
struct Options {
    from: String,
    to: String,
    is_dry_run: bool,
    is_agreed: bool,
    is_json: bool,
    keeps_export: bool,
    commit: Option<String>,
}

fn refuse(message: impl std::fmt::Display) -> Refusal {
    Refusal(format!("codemap move: {message}"))
}

fn read(args: &[String]) -> Result<Options, Refusal> {
    let mut options = Options::default();
    let mut paths = Vec::new();
    let mut left = args.iter();
    while let Some(arg) = left.next() {
        match &**arg {
            "--dry-run" => options.is_dry_run = true,
            "--yes" => options.is_agreed = true,
            "--json" => options.is_json = true,
            "--keep-export" => options.keeps_export = true,
            "--commit" => {
                let message = left.next().filter(|text| !text.is_empty() && !text.starts_with('-'));
                options.commit = Some(
                    message
                        .ok_or_else(|| refuse("\"--commit\" requires a message string."))?
                        .clone(),
                );
            }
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
                print(describe(&answer, &options));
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
    let mut request = MoveRequest {
        config: &config,
        from: &options.from,
        to: &options.to,
        mode: Mode::DryRun,
        commits: options.commit.is_some(),
        keeps_export: options.keeps_export,
    };
    let open = || open_index(&config, &need);
    if !options.is_agreed {
        let preview = move_files(&open()?, &request)?;
        if options.is_dry_run || !can_ask() {
            return Ok(Some(preview));
        }
        note(describe(&preview, options));
        if !ask()? {
            print("move: nothing was changed.");
            return Ok(None);
        }
    }
    request.mode = Mode::Apply;
    let answer = move_files(&open()?, &request)?;
    if let Some(message) = &options.commit {
        commit_move(&config.root, message, &answer)?;
    }
    Ok(Some(answer))
}

fn describe(answer: &MoveAnswer, options: &Options) -> String {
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
    let verb = if is_done { "moved" } else { "would move" };
    match &*answer.moved {
        [first, ..] if first.symbol.is_some() => {
            let symbols = answer.moved.iter().filter_map(|it| it.symbol.as_deref());
            let names = symbols.collect::<Vec<_>>().join(", ");
            _ = writeln!(text, "move: {verb} {names} from {} to {}", first.from, first.to);
        }
        [file] => _ = writeln!(text, "move: {verb} {} to {}", file.from, file.to),
        files => {
            let (from, to, count) = (&options.from, &options.to, js::counted(files.len(), "file"));
            _ = writeln!(text, "move: {verb} {from} to {to}, {count}");
        }
    }
    let names = js::counted(summary.names_changed, "import");
    let files = js::counted(summary.files_changed, "file");
    let verb = if is_done { "corrected" } else { "would correct" };
    _ = writeln!(text, "move: {verb} {names} in {files}");
    for name in &answer.changed {
        let (path, line) = (&name.file_path, name.line_start);
        let what = match (&*name.before, &*name.after) {
            ("", after) => format!("+ {after}"),
            (before, "") => format!("- {before}"),
            (before, after) => format!("{before} -> {after}"),
        };
        _ = writeln!(text, "  - {path}:{line} {what}");
    }
    if summary.left_alone == 0 {
        text += "move: nothing is left to check by hand.\n";
    } else {
        let places = js::counted(summary.left_alone, "place");
        _ = writeln!(text, "move: {places} left alone, to check by hand:");
        for place in most_different(&answer.left_alone) {
            let (path, line) = (&place.file_path, place.line_start);
            _ = writeln!(text, "  - {path}:{line} {} ({})", place.text, place.reason);
        }
        if let more @ 1.. = summary.left_alone.saturating_sub(MOST_PLACES) {
            _ = writeln!(text, "  and {more} more. `--json` lists them all.");
        }
    }
    if !is_done {
        text += "Nothing was written. Add --yes to do it.\n";
    }
    js::trim_end(&text).to_owned()
}

/// The first places, and before others that say the same again, those that say
/// something new: 200 imports can need one line in a `package.json`.
fn most_different(places: &[LeftAlone]) -> Vec<&LeftAlone> {
    let mut times: FxHashMap<(&str, &str), usize> = FxHashMap::default();
    let mut ranked: Vec<(usize, &LeftAlone)> = Vec::new();
    for place in places {
        let before = times.entry((&place.text, &place.reason)).or_default();
        ranked.push((*before, place));
        *before += 1;
    }
    ranked.sort_by_key(|(before, _)| *before);
    ranked.truncate(MOST_PLACES);
    let mut shown: Vec<&LeftAlone> = ranked.into_iter().map(|(_, place)| place).collect();
    shown.sort_unstable();
    shown
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_line(line: &str) -> Result<Options, String> {
        read(&line.split(' ').map(str::to_owned).collect::<Vec<_>>()).map_err(|refusal| refusal.0)
    }

    #[test]
    fn reads_two_paths_and_the_options() {
        let options = read_line("a.ts --json b.ts --yes --keep-export").unwrap();
        assert_eq!((&*options.from, &*options.to), ("a.ts", "b.ts"));
        assert!(options.is_json && options.is_agreed && !options.is_dry_run);
        assert!(options.keeps_export);
    }

    #[test]
    fn says_what_is_wrong() {
        for (line, problem) in [
            ("a", "requires <path> and <new path>."),
            ("a b c", "unexpected argument \"c\"."),
            ("a b --commit --yes", "\"--commit\" requires a message string."),
            ("a b --yes --dry-run", "--dry-run and --yes are mutually exclusive."),
            ("a b --force", "unknown option \"--force\". Run `codemap move --help` for usage."),
        ] {
            assert_eq!(read_line(line).unwrap_err(), format!("codemap move: {problem}"), "{line}");
        }
    }
}
