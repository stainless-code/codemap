use std::path::Path;

use codemap_project::{Refusal, git};

use crate::git::{Answer, Given, cannot_start, run};

/// Why a base can't be compared with.
#[derive(Debug, PartialEq, Eq)]
pub enum NoBase {
    NoRepository,
    /// The reason, without the option that it belongs to.
    NotFound(String),
}

impl std::fmt::Display for NoBase {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Self::NoRepository => formatter.write_str("--base requires a git repository."),
            Self::NotFound(reason) => write!(formatter, "--base: {reason}"),
        }
    }
}

impl std::error::Error for NoBase {}

/// The commit that a branch, tag or commit names.
pub fn resolve(root: &Path, name: &str) -> Result<String, NoBase> {
    if git::find_top(root).is_none() {
        return Err(NoBase::NoRepository);
    }
    let commit = format!("{name}^{{commit}}");
    let answer = ask(root, &["rev-parse", "--verify", "--end-of-options", &commit])?;
    if answer.is_success {
        return Ok(answer.text().trim_ascii().to_owned());
    }
    let reason =
        if answer.stderr.is_empty() { String::new() } else { format!(" ({})", answer.stderr) };
    let hint = shallow_hint(root);
    Err(NoBase::NotFound(format!(r#"cannot resolve "{name}" to a commit{reason}.{hint}"#)))
}

/// Where `HEAD` left the history of `name`.
pub fn merge_base(root: &Path, name: &str) -> Result<String, NoBase> {
    let commit = resolve(root, name)?;
    let answer = ask(root, &["merge-base", &commit, "HEAD"])?;
    if answer.is_success {
        return Ok(answer.text().trim_ascii().to_owned());
    }
    let hint = shallow_hint(root);
    Err(NoBase::NotFound(format!(r#"cannot find a merge base for "{name}" and HEAD.{hint}"#)))
}

fn ask(root: &Path, args: &[&str]) -> Result<Answer, NoBase> {
    run(root, args, Given::default()).map_err(|error| {
        let Refusal(reason) = cannot_start(&error);
        NoBase::NotFound(reason)
    })
}

fn shallow_hint(root: &Path) -> &'static str {
    if git::ask(root, &["rev-parse", "--is-shallow-repository"]).as_deref() == Some("true") {
        " This clone has shallow history, so older refs may be missing; fetch the rest with `git fetch --unshallow`, then retry."
    } else {
        ""
    }
}
