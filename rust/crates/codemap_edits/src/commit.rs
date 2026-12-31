//! `--commit`: a commit with only the files that a run changed.

use std::env;
use std::io::{self, Write};
use std::path::Path;
use std::process::{Command, Output, Stdio};

use codemap_project::{fold, git};
use codemap_text::js;
use rustc_hash::FxHashSet;

use crate::Problem;
use crate::answer::{Answer, Mode, StoppedBy};
use crate::moving::{MoveAnswer, MovedFile};

/// Commits what the run wrote. Nothing happens after a conflict, or if nothing
/// was written.
pub fn commit(root: &Path, message: &str, answer: &Answer) -> Result<(), Problem> {
    if !answer.applied || !answer.conflicts.is_empty() {
        return Ok(());
    }
    if let Some(stopped) = answer.terminated_by.filter(|stopped| *stopped != StoppedBy::Empty) {
        return Err(Problem::Refused(format!(
            "codemap apply: --commit requires fixpoint terminated_by \"empty\" (got \"{}\"). Omit --commit or raise --max-passes.",
            stopped.text()
        )));
    }
    let files: Vec<&str> = answer.files.iter().map(|file| file.file_path.as_str()).collect();
    if files.is_empty() {
        return Ok(());
    }
    commit_files(root, message, &files, &[])
}

fn commit_files(
    root: &Path,
    message: &str,
    files: &[&str],
    respelled: &[&MovedFile],
) -> Result<(), Problem> {
    let from_stdin = ["--pathspec-from-file=-", "--pathspec-file-nul"];
    let run = |args: &[&str], input: &str, state: &str| {
        let args = [&["--literal-pathspecs"], args].concat();
        let reason = match in_own_language(root).args(&args).with_input(input) {
            Ok(output) if output.status.success() => return Ok(()),
            Ok(output) => why(&output),
            Err(error) => error.to_string(),
        };
        Err(Problem::Refused(format!(
            "git {} failed: {reason} {state} Files: {}. Fix the cause and commit them, or undo them with Git.",
            args[1],
            files.join(", ")
        )))
    };
    let paths = files.join("\0");
    let written = "The edits are on disk.";
    let staged = "The edits are on disk and staged.";
    if respelled.is_empty() {
        // Git may track one of them although a rule ignores it.
        run(&[&["add", "--force"], &from_stdin[..]].concat(), &paths, written)?;
        return run(
            &[&["commit", "--only", "-m", message], &from_stdin[..]].concat(),
            &paths,
            staged,
        );
    }
    // Where the disk ignores case, Git finds the file under its old name too, and
    // keeps that. So the old name is taken away by itself.
    let old: Vec<&str> = respelled.iter().map(|file| &*file.from).collect();
    run(&["update-index", "-z", "--force-remove", "--stdin"], &old.join("\0"), written)?;
    let left: Vec<&str> = files.iter().copied().filter(|path| !old.contains(path)).collect();
    run(&[&["add", "--force"], &from_stdin[..]].concat(), &left.join("\0"), written)?;
    run(&["commit", "-m", message], "", staged)
}

/// Commits a move: the files at their new places, those that have gone, and those
/// with a changed import.
pub fn commit_move(root: &Path, message: &str, answer: &MoveAnswer) -> Result<(), Problem> {
    if !answer.applied || !answer.conflicts.is_empty() {
        return Ok(());
    }
    // Git can't be told about a file that it never knew and that is gone.
    let known = git::list_tracked_files(root)?.unwrap_or_default();
    let mut files: Vec<&str> = answer.changed.iter().map(|name| &*name.file_path).collect();
    files.extend(answer.moved.iter().map(|file| &*file.to));
    files.extend(answer.moved.iter().map(|file| &*file.from).filter(|path| known.contains(*path)));
    files.sort_unstable();
    files.dedup();
    let same_file = answer.moved.iter().filter(|file| fold(&file.from) == fold(&file.to));
    let respelled: Vec<&MovedFile> = same_file.filter(|file| known.contains(&file.from)).collect();
    commit_files(root, message, &files, &respelled)
        .map_err(|problem| problem.of_command("codemap apply", "codemap move"))
}

/// Git as the person has it, because hooks and messages are theirs.
fn in_own_language(root: &Path) -> Command {
    let mut git = git::command(root);
    for name in ["LC_ALL", "LANG"] {
        match env::var_os(name) {
            Some(value) => git.env(name, value),
            None => git.env_remove(name),
        };
    }
    git
}

trait WithInput {
    fn with_input(&mut self, input: &str) -> io::Result<Output>;
}

impl WithInput for Command {
    /// The list goes through stdin, because a command line has an end.
    fn with_input(&mut self, input: &str) -> io::Result<Output> {
        let mut started =
            self.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
        if let Some(mut stdin) = started.stdin.take() {
            // Git that ended early says why itself.
            drop(stdin.write_all(input.as_bytes()));
        }
        started.wait_with_output()
    }
}

fn why(output: &Output) -> String {
    for text in [&output.stderr, &output.stdout] {
        let text = String::from_utf8_lossy(text);
        let text = js::trim(&text);
        if !text.is_empty() {
            return text.to_owned();
        }
    }
    let code = output.status.code().map_or_else(|| "null".to_owned(), |code| code.to_string());
    format!("git exited with code {code}.")
}

/// A commit takes whole files, so changes of somebody else must not be in them.
/// `asked` says whether the person wants to write, `written` are the files that
/// this run changed itself.
pub(crate) fn check_is_clean(
    root: &Path,
    files: &[&str],
    written: &FxHashSet<String>,
    asked: Mode,
) -> Result<(), Problem> {
    let files: Vec<&str> = files.iter().copied().filter(|file| !written.contains(*file)).collect();
    let changed = changed_files(root, &files)?.join(", ");
    if changed.is_empty() {
        return Ok(());
    }
    Err(Problem::Refused(if asked == Mode::DryRun {
        format!(
            "codemap apply: --dry-run with --commit: nothing was written, and a real run would be refused because a file it would edit has uncommitted changes: {changed}. Commit or stash your changes in those files first, or omit --commit (leave out commit_message)."
        )
    } else {
        format!(
            "codemap apply: --commit stages whole files, so it cannot run while a file it edits has uncommitted changes. Commit or stash your changes in {changed} first, or omit --commit (leave out commit_message)."
        )
    }))
}

/// A name that only changes its case is committed with all that is staged, so
/// nothing else may be.
pub(crate) fn check_nothing_is_staged(root: &Path) -> Result<(), Problem> {
    let staged = ask(root, &["diff", "--cached", "--name-only"], "a look at what is staged")?;
    if staged.is_none_or(|staged| staged.is_empty()) {
        return Ok(());
    }
    Err(Problem::Refused(
        "codemap apply: --commit can't commit a name that only changes its case while other changes are staged. Commit them first, or omit --commit (leave out commit_message).".to_owned(),
    ))
}

/// Tracked files with changes, staged or not. A new file may be committed
/// whole.
fn changed_files<'a>(root: &Path, files: &[&'a str]) -> Result<Vec<&'a str>, Problem> {
    if files.is_empty() {
        return Ok(Vec::new());
    }
    let revision = "a clean-tree check via `git rev-parse`";
    let Some(prefix) = ask(root, &["rev-parse", "--show-prefix"], revision)? else {
        return Ok(Vec::new());
    };
    let Some(top) = ask(root, &["rev-parse", "--show-toplevel"], revision)? else {
        return Ok(Vec::new());
    };
    // `git status` can't read a list of files, so it says it for all.
    let status = ["status", "--porcelain=v1", "-z", "--untracked-files=no"];
    let top = Path::new(without_line_end(&top));
    let Some(status) = ask(top, &status, "a clean-tree check via `git status`")? else {
        return Ok(Vec::new());
    };
    let mut changed = FxHashSet::default();
    let mut records = status.split('\0');
    while let Some(record) = records.next() {
        let Some((kind, path)) = record.split_at_checked(3) else { continue };
        changed.insert(path);
        if kind.contains(['R', 'C']) {
            // Where it was before.
            records.next();
        }
    }
    let prefix = without_line_end(&prefix);
    let is_changed = |file: &&str| changed.contains(format!("{prefix}{file}").as_str());
    Ok(files.iter().copied().filter(is_changed).collect())
}

fn without_line_end(text: &str) -> &str {
    text.trim_end_matches(['\n', '\r'])
}

/// Nothing without a repository.
fn ask(folder: &Path, args: &[&str], what: &str) -> Result<Option<String>, Problem> {
    let reason = match git::command(folder).args(args).output() {
        Ok(output) if output.status.success() => {
            return Ok(Some(String::from_utf8_lossy(&output.stdout).into_owned()));
        }
        Ok(output) if String::from_utf8_lossy(&output.stderr).contains("not a git repository") => {
            return Ok(None);
        }
        Ok(output) => why(&output),
        Err(error) => error.to_string(),
    };
    Err(Problem::Refused(format!("codemap apply: --commit needs {what}, but git failed: {reason}")))
}
