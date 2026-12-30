//! `--changed-since`: only what a change touches.

use std::path::Path;
use std::process::Output;

use codemap_db::rusqlite::types::Value;
use codemap_project::{Config, DiskSpelling, git, state};
use codemap_text::js;
use rustc_hash::FxHashSet;

/// The columns that name a file of the project.
pub(crate) const PATHS: [&str; 5] = ["path", "file_path", "from_path", "to_path", "resolved_path"];

/// Whether a row is about one of the files. One without any path stays.
pub(crate) fn touches<'a>(
    columns: &[String],
    files: &'a FxHashSet<String>,
) -> impl Fn(&Vec<Value>) -> bool + 'a {
    let places: Vec<usize> =
        PATHS.iter().filter_map(|path| columns.iter().position(|name| name == path)).collect();
    move |row| {
        let mut has_path = false;
        for place in &places {
            if let Value::Text(path) = &row[*place] {
                if files.contains(path) {
                    return true;
                }
                has_path = true;
            }
        }
        !has_path
    }
}

/// Files of the project that differ between the last common commit with `since`
/// and the disk, new ones too.
pub fn files_changed_since(since: &str, config: &Config) -> Result<FxHashSet<String>, String> {
    let root = &config.root;
    if js::trim(since).is_empty() {
        return Err("--changed-since requires a non-empty ref".to_owned());
    }
    let commit = format!("{since}^{{commit}}");
    let found = run(root, &["rev-parse", "--show-prefix", "--verify", &commit])
        .map_err(|reason| format!("cannot resolve \"{since}\" to a commit{}", in_brackets(&reason)))
        .map_err(|reason| with_option(&reason))?;
    let range = format!("{since}...HEAD");
    let differ = run(root, &["diff", "--name-only", "-z", "--relative", &range])
        .map_err(|reason| {
            git::missing_files(since, &reason)
                .unwrap_or_else(|| format!("git diff failed{}", in_brackets(&reason)))
        })
        .map_err(|reason| with_option(&reason))?;
    let status = ["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "-uall"];
    let edited = run(root, &[&status[..], &["--", "."]].concat())
        .map_err(|reason| format!("git status failed{}", in_brackets(&reason)))
        .map_err(|reason| with_option(&reason))?;

    let prefix = found.split('\n').next().unwrap_or_default().len();
    let edited = edited.split('\0').filter_map(|line| line.get("XY ".len() + prefix..));
    let spelling = DiskSpelling::of(root);
    let is_ours = |path: &&str| !state::is_written_by_codemap(root, &config.state_dir, path);
    let files = differ.split('\0').chain(edited).filter(|path| !path.is_empty()).filter(is_ours);
    Ok(files
        .map(|path| match &spelling {
            Some(spelling) => spelling.spell(path),
            None => path.to_owned(),
        })
        .collect())
}

fn with_option(reason: &str) -> String {
    format!("--changed-since: {reason}")
}

fn in_brackets(reason: &str) -> String {
    if reason.is_empty() { String::new() } else { format!(" ({reason})") }
}

/// What Git says, or why it doesn't.
fn run(root: &Path, args: &[&str]) -> Result<String, String> {
    let Output { status, stdout, stderr } =
        git::command(root).args(args).output().map_err(|error| error.to_string())?;
    if status.success() {
        Ok(String::from_utf8_lossy(&stdout).into_owned())
    } else {
        Err(js::trim(&String::from_utf8_lossy(&stderr)).to_owned())
    }
}
