use std::env;

use codemap_project::Refusal;
use codemap_project::config::Overrides;

pub(crate) const USAGE: &str = r#"Usage: codemap [options] [command]

This is the next version of codemap. It has these commands so far:
  codemap [--root DIR] [--config FILE] [--full]
  codemap [--root DIR] [--config FILE] --files <paths...>
  codemap query [--json] "<SQL>"
  codemap version

Options:
  --root DIR      Project folder. Default: from the current one up to the root of the
                  Git repository, the nearest folder with a config in .codemap/,
                  else the topmost one with an index, else the root of the
                  repository
  --full          Full rebuild
  --files PATHS   Only these files
  --performance   Print time and peak memory of each phase, and the 10 slowest
                  files of a full rebuild
  --state-dir DIR State directory for codemap-managed files (default .codemap/ under root)
  --churn-since REF
                  Only count git commits after REF for file_churn ingest
                  (overrides config churn.since)
  --with-churn-lines
                  Count added and removed lines per file in Git's history
                  (until churn.lines changes in the config)
  --help, -h      Show this help
"#;

const FOR_HELP: &str = "Run codemap --help for usage.";

/// The options that every command takes, and the rest.
#[derive(Debug, Default)]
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
            arg if arg.starts_with('-') => {
                return Err(refusal(&format!("unknown option \"{arg}\"\n{FOR_HELP}")));
            }
            arg => return Err(refusal(&format!("unexpected argument \"{arg}\"\n{FOR_HELP}"))),
        }
    }
    Ok(IndexOptions { overrides, measures, run })
}

pub(crate) fn refusal(message: &str) -> Refusal {
    Refusal(format!("codemap: {message}"))
}
