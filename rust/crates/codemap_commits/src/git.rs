//! Runs Git for answers that are read whole.

use std::ffi::OsStr;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::thread;

use codemap_project::{Refusal, git};
use codemap_text::js;
use regex::Regex;

pub(crate) struct Answer {
    pub(crate) is_success: bool,
    pub(crate) stdout: Vec<u8>,
    pub(crate) stderr: String,
}

/// What a call of Git gets besides its arguments.
#[derive(Clone, Copy, Default)]
pub(crate) struct Given<'a> {
    /// Another index than the one of the repository.
    pub(crate) index: Option<&'a Path>,
    pub(crate) input: &'a [u8],
}

pub(crate) fn run<A: AsRef<OsStr>>(folder: &Path, args: &[A], given: Given) -> io::Result<Answer> {
    let mut command = git::command(folder);
    // A question must not write the index that others use.
    command.args(args).env("GIT_OPTIONAL_LOCKS", "0");
    if let Some(index) = given.index {
        command.env("GIT_INDEX_FILE", index);
    }
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut started = command.spawn()?;
    let mut stdin = started.stdin.take().expect("it is piped");
    let output = thread::scope(|scope| {
        scope.spawn(move || {
            // Git may end before it has read everything, and says why itself.
            drop(stdin.write_all(given.input));
        });
        started.wait_with_output()
    })?;
    Ok(Answer {
        is_success: output.status.success(),
        stdout: output.stdout,
        stderr: js::trim(&String::from_utf8_lossy(&output.stderr)).to_owned(),
    })
}

impl Answer {
    pub(crate) fn text(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    /// The entries of an answer to a question with `-z`.
    pub(crate) fn entries(&self) -> Vec<String> {
        records(&self.stdout).map(|entry| String::from_utf8_lossy(entry).into_owned()).collect()
    }
}

pub(crate) fn records(answer: &[u8]) -> impl Iterator<Item = &[u8]> {
    answer.split(|byte| *byte == 0).filter(|record| !record.is_empty())
}

/// Why a commit can't be read, if parts of it aren't in this clone.
pub(crate) fn missing_files_message(commit: &str, stderr: &str) -> Option<String> {
    static MISSING: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"could not fetch [0-9a-f]+ from promisor remote|unable to read (?:tree |sha1 file of .*)?\(?[0-9a-f]{40}|failed to unpack tree object|not a tree object",
        )
        .expect("a valid pattern")
    });
    if !MISSING.is_match(stderr) {
        return None;
    }
    let reason = stderr
        .split('\n')
        .find(|line| {
            !line.to_ascii_lowercase().starts_with("warning:") && !js::trim(line).is_empty()
        })
        .map(js::trim_end)?;
    Some(format!(
        "The files of the base commit {commit} aren't in this clone, and Git could not download them. Git says: {reason}"
    ))
}

/// The folder of the project below the top of its repository, `""` for the top.
pub fn project_folder(root: &Path) -> String {
    let below = git::find_top(root).and_then(|top| codemap_project::paths::below(&top, root));
    below.unwrap_or_default()
}

pub(crate) fn top_of(root: &Path) -> PathBuf {
    git::find_top(root).unwrap_or_else(|| root.to_owned())
}

pub(crate) fn cannot_start(error: &io::Error) -> Refusal {
    Refusal(format!("Git can't be started: {error}"))
}
