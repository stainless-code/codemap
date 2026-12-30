use std::env;

use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_text::js;

pub(crate) const USAGE: &str = r#"Usage: codemap [options] [command]

This is the next version of codemap. It has these commands so far:
  codemap [--root DIR] [--config FILE] --full
  codemap query [--json] "<SQL>"
  codemap query [--json] --recipe <id>
  codemap recipes [<term>] [--json]   # browse or search recipes
  codemap schema [--compact]          # tables and columns of the index
  codemap impact <target> [--json]
  codemap changes [--base <ref>] [--limit <N>] [--json]
  codemap gate [--base <ref>] [--json] [--list] [--init [--write]]
  codemap pr-comment <report>... [--json]
  codemap agents install | status | uninstall
  codemap skill [<topic> | --full]
  codemap rule
  codemap version

Short names for some recipes (they take the flags of query):
  codemap no-callers        # query --recipe exported-functions-without-callers
  codemap deprecated        # query --recipe deprecated-symbols
  codemap boundaries        # query --recipe rule-violations --params kind=boundary
  codemap most-imported     # query --recipe fan-in
  codemap least-covered     # query --recipe exports-by-coverage

Options:
  --root DIR      Project folder. Default: from the current one up to the root of the
                  Git repository, the nearest folder with a config in .codemap/,
                  else the topmost one with an index, else the root of the
                  repository
  --full          Full rebuild
  --performance   Print time and peak memory of each phase, and the 10 slowest
                  files of a full rebuild
  --state-dir DIR State directory for codemap-managed files (default .codemap/ under root)
  --churn-since REF
                  Only count git commits after REF for file_churn ingest
                  (overrides config churn.since)
  --with-churn-lines
                  Count added and removed lines per file in Git's history
                  (until churn.lines changes in the config)
  --with-clones   Look for copied code (until clones changes in the config)
  --help, -h      Show this help
"#;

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
}

pub(crate) fn read_index_options(rest: &[String]) -> Result<IndexOptions, Refusal> {
    let mut overrides = Overrides::default();
    let mut measures = false;
    let mut is_full = false;
    let mut left = rest.iter();
    while let Some(arg) = left.next() {
        match &**arg {
            "--full" => is_full = true,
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
                return Err(refusal(&format!("this version doesn't have {arg} yet. {FOR_HELP}")));
            }
            arg if arg.starts_with('-') => {
                return Err(refusal(&format!("unknown option \"{arg}\"\n{FOR_HELP}")));
            }
            arg => return Err(refusal(&format!("unexpected argument \"{arg}\"\n{FOR_HELP}"))),
        }
    }
    if is_full {
        Ok(IndexOptions { overrides, measures })
    } else {
        Err(refusal("this version can't update an index yet. Run `codemap --full`."))
    }
}

pub(crate) fn refusal(message: &str) -> Refusal {
    Refusal(format!("codemap: {message}"))
}

/// A number as JavaScript reads it: `7`, `1e3` or `0x10`, and `0` for nothing.
pub(crate) fn whole_number(text: &str) -> Option<u64> {
    let text = js::trim(text);
    if text.is_empty() {
        return Some(0);
    }
    if let Some(digits) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
        return u64::from_str_radix(digits, 16).ok();
    }
    if text.contains(|c: char| !(c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'))) {
        return None;
    }
    let number: f64 = text.parse().ok()?;
    let is_whole = number >= 0.0 && number.fract() == 0.0;
    #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "checked above")]
    is_whole.then_some(number as u64)
}

/// `--base=main` is one argument, `--base main` are two.
pub(crate) fn split_flag(arg: &str) -> (&str, Option<&str>) {
    match arg.split_once('=') {
        Some((flag, value)) if flag.starts_with("--") => (flag, Some(value)),
        _ => (arg, None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_number_is_read_like_in_javascript() {
        for (text, number) in [
            ("7", Some(7)),
            (" 7 ", Some(7)),
            ("", Some(0)),
            ("1e3", Some(1000)),
            ("0x10", Some(16)),
            ("-0", Some(0)),
            ("-1", None),
            ("1.5", None),
            ("7a", None),
            ("inf", None),
        ] {
            assert_eq!(whole_number(text), number, "{text}");
        }
    }
}
