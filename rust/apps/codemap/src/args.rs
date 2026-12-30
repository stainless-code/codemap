use std::env;

use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_text::{js, removed_message, renamed_message};

pub(crate) const USAGE: &str = include_str!("help/codemap.txt").trim_ascii_end();

const FOR_HELP: &str = "Run codemap --help for usage.";

/// The options that every command takes, and the rest.
#[derive(Clone, Debug, Default)]
pub(crate) struct Args {
    pub(crate) root: Option<String>,
    pub(crate) config: Option<String>,
    /// The option, or the variable `CODEMAP_STATE_DIR`.
    pub(crate) state_dir: Option<String>,
    pub(crate) rest: Vec<String>,
}

pub(crate) fn read(args: &[String]) -> Args {
    let mut read = Args::default();
    let mut left = args.iter();
    while let Some(arg) = left.next() {
        let place = match &**arg {
            "--root" => &mut read.root,
            "--config" => &mut read.config,
            "--state-dir" => &mut read.state_dir,
            "--" => {
                read.rest.push(arg.clone());
                read.rest.extend(left.cloned());
                break;
            }
            _ => {
                read.rest.push(arg.clone());
                continue;
            }
        };
        match left.next().filter(|value| !value.is_empty()) {
            Some(value) => *place = Some(value.clone()),
            None => read.rest.push(arg.clone()),
        }
    }
    let is_given = read.state_dir.as_ref().is_some_and(|folder| !folder.is_empty());
    if !is_given {
        read.state_dir = env::var("CODEMAP_STATE_DIR").ok();
    }
    read
}

/// The options of a run that fills the index.
pub(crate) struct IndexOptions {
    pub(crate) overrides: Overrides,
    /// `--performance`
    pub(crate) measures: bool,
    pub(crate) run: Run,
}

pub(crate) enum Run {
    /// What has changed since the last run.
    Update,
    /// `--full`
    Full,
    /// `--files`, as they were typed
    Files(Vec<String>),
}

pub(crate) fn read_index_options(rest: &[String]) -> Result<IndexOptions, Refusal> {
    let mut overrides = Overrides::default();
    let mut measures = false;
    let mut run = Run::Update;
    if let [first, named @ ..] = rest
        && first == "--files"
    {
        if let Some(option) = named.iter().find(|name| name.starts_with('-')) {
            return Err(refusal(&format!(
                "unexpected option \"{option}\" after --files\n{FOR_HELP}"
            )));
        }
        if named.is_empty() {
            return Err(refusal(&format!("--files requires at least one path\n{FOR_HELP}")));
        }
        return Ok(IndexOptions { overrides, measures, run: Run::Files(named.to_vec()) });
    }
    let mut left = rest.iter();
    while let Some(arg) = left.next() {
        match &**arg {
            "--full" => run = Run::Full,
            "--with-clones" => overrides.clones = true,
            "--with-churn-lines" => overrides.churn_lines = true,
            "--churn-since" => {
                let since = left.next().filter(|since| !since.starts_with('-'));
                let since =
                    since.ok_or_else(|| refusal("--churn-since requires a git revision"))?;
                overrides.churn_since = Some(since.clone());
            }
            "--performance" => measures = true,
            "--files" => {
                return Err(refusal(&format!("{arg} must be the first index option\n{FOR_HELP}")));
            }
            arg => {
                let known = renamed_message(arg).or_else(|| removed_message(arg));
                let problem = known.unwrap_or_else(|| {
                    let what =
                        if arg.starts_with('-') { "unknown option" } else { "unexpected argument" };
                    format!("{what} \"{arg}\"")
                });
                return Err(refusal(&format!("{problem}\n{FOR_HELP}")));
            }
        }
    }
    Ok(IndexOptions { overrides, measures, run })
}

pub(crate) fn refusal(message: &str) -> Refusal {
    Refusal(format!("codemap: {message}"))
}

/// `7`, `1e3` or `0x10`, as JavaScript reads it.
pub(crate) fn whole_number(text: &str) -> Option<u32> {
    let number = js::to_number(text).filter(|number| *number >= 0.0 && number.fract() == 0.0)?;
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "too large is as good as the largest"
    )]
    Some(number as u32)
}

/// `--base=main` is one argument, `--base main` are two.
pub(crate) fn split_flag(arg: &str) -> (&str, Option<&str>) {
    match arg.split_once('=') {
        Some((flag, value)) if flag.starts_with("--") => (flag, Some(value)),
        _ => (arg, None),
    }
}
