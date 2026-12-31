//! Which files differ between a commit and the working tree.

use std::fs::{self, File, FileTimes};
use std::path::Path;
use std::thread;
use std::time::{Duration, SystemTime};

use codemap_project::state::WrittenFiles;
use codemap_project::{DiskSpelling, Refusal, fold, git};
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::git::{Given, cannot_start, missing_files_message, project_folder, run};
use crate::revision::{NoBase, merge_base, way_out};

/// A file with its path at the commit and in the working tree. One of them is
/// missing for a new or deleted file.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ChangedFile {
    pub before: Option<String>,
    pub after: Option<String>,
}

#[derive(Debug, Default)]
pub struct Changed {
    pub files: Vec<ChangedFile>,
    /// How many changed files of the repository aren't in this project.
    pub outside_project: usize,
}

/// The project whose files are compared.
#[derive(Clone, Copy, Debug)]
pub struct Place<'a> {
    pub root: &'a Path,
    pub state_dir: &'a Path,
}

/// All files that were changed since `HEAD` left the history of `name`, for
/// `--changed-since`. A renamed file counts under its new path, unless
/// `renames_count_twice`.
pub fn changed_since(
    place: Place,
    name: &str,
    renames_count_twice: bool,
) -> Result<FxHashSet<String>, Refusal> {
    let refuse = |reason: String| Refusal(format!("--changed-since: {reason}"));
    if js::trim(name).is_empty() {
        return Err(Refusal("--changed-since requires a non-empty ref".to_owned()));
    }
    let ask = |args: &[&str]| run(place.root, args, Given::default()).map_err(|e| cannot_start(&e));
    let because = |stderr: &str| {
        if stderr.is_empty() { String::new() } else { format!(" ({stderr})") }
    };

    let commit = format!("{name}^{{commit}}");
    let found = ask(&["rev-parse", "--show-prefix", "--verify", &commit])?;
    if !found.is_success {
        let reason = because(&found.stderr);
        let way_out = way_out(place.root, name);
        let stop = if way_out.is_empty() { "" } else { "." };
        return Err(refuse(format!(
            r#"cannot resolve "{name}" to a commit{reason}{stop}{way_out}"#
        )));
    }
    let range = format!("{name}...HEAD");
    let mut args = vec!["diff", "--name-only", "-z", "--relative"];
    if renames_count_twice {
        args.push("--no-renames");
    }
    args.push(&range);
    let committed = ask(&args)?;
    if !committed.is_success {
        if let Err(NoBase::NotFound(reason)) = merge_base(place.root, name) {
            return Err(refuse(reason));
        }
        return Err(refuse(
            missing_files_message(name, &committed.stderr)
                .unwrap_or_else(|| format!("git diff failed{}", because(&committed.stderr))),
        ));
    }
    let open = ask(&["status", "--porcelain", "-z", "--no-renames", "-uall", "--", "."])?;
    if !open.is_success {
        return Err(refuse(format!("git status failed{}", because(&open.stderr))));
    }

    let prefix = found.text().split('\n').next().map_or(0, str::len);
    let open = open.entries();
    // `XY <path>`, always from the top of the repository.
    let open = open.iter().filter_map(|record| record.get("XY ".len() + prefix..));
    let spelling = DiskSpelling::of(place.root);
    let own = WrittenFiles::of(place.root, place.state_dir);
    let committed = committed.entries();
    Ok(committed
        .iter()
        .map(String::as_str)
        .chain(open)
        .filter(|path| !own.has(path))
        .map(|path| spelled(spelling.as_ref(), path))
        .collect())
}

/// Every file that differs between `commit` and the working tree, with
/// uncommitted and new files.
pub fn changed_to_working_tree(place: Place, commit: &str) -> Result<Changed, Refusal> {
    let Place { root, state_dir } = place;
    let own = WrittenFiles::of(root, state_dir);
    let spelling = DiskSpelling::of(root);
    let mut listed = list_files(root, spelling.is_some())?;
    listed.tracked.retain(|path| !own.has(path));
    listed.untracked.retain(|path| !own.has(path));
    let folder = project_folder(root);
    let spell = |path: &str| spelled(spelling.as_ref(), path);
    // Reading the names of all folders takes about as long as Git does.
    let (records, on_disk) = thread::scope(|scope| {
        let records = scope.spawn(|| read_differences(root, commit, &folder, &listed.untracked));
        let on_disk: Vec<String> = listed.tracked.iter().map(|path| spell(path)).collect();
        (records.join().expect("it doesn't panic"), on_disk)
    });
    let records = records?;

    let repositories = listed.untracked.iter().filter(|path| path.ends_with('/'));
    let mut changed = Changed {
        files: repositories
            .map(|path| ChangedFile { before: None, after: Some(spell(path)) })
            .collect(),
        outside_project: 0,
    };
    let in_project = |path: &str| {
        if folder.is_empty() {
            return Some(path.to_owned());
        }
        path.strip_prefix(&*folder)?.strip_prefix('/').map(str::to_owned)
    };
    let mut records = records.iter();
    while let (Some(status), Some(path)) = (records.next(), records.next()) {
        let first = in_project(path);
        let second = if status.starts_with('R') {
            records.next().and_then(|path| in_project(path))
        } else {
            first.clone()
        };
        let file = ChangedFile {
            before: first.filter(|_| status != "A"),
            after: second.filter(|_| status != "D").map(|path| spell(&path)),
        };
        match file.after.as_ref().or(file.before.as_ref()) {
            None => changed.outside_project += 1,
            Some(path) if own.has(path) => {}
            Some(_) => changed.files.push(file),
        }
    }
    if spelling.is_none() {
        return Ok(changed);
    }

    let may_be_respelled = on_disk != listed.tracked
        || changed.files.iter().any(|file| file.before.is_some() && file.before != file.after);
    if may_be_respelled {
        let mut at_commit = ask(root, &["ls-tree", "-r", "--name-only", "-z", commit])?;
        at_commit.retain(|path| !own.has(path));
        let on_disk: Vec<String> =
            on_disk.into_iter().chain(listed.untracked.iter().map(|path| spell(path))).collect();
        changed.files = join_respelled(changed.files, &at_commit, &on_disk);
    }
    Ok(changed)
}

/// Where the files are now that have another path since then.
pub fn moved_paths(files: &[ChangedFile]) -> FxHashMap<String, String> {
    files
        .iter()
        .filter_map(|file| Some((file.before.clone()?, file.after.clone()?)))
        .filter(|(before, after)| before != after)
        .collect()
}

fn spelled(spelling: Option<&DiskSpelling>, path: &str) -> String {
    spelling.map_or_else(|| path.to_owned(), |spelling| spelling.spell(path))
}

fn ask(root: &Path, args: &[&str]) -> Result<Vec<String>, Refusal> {
    ask_with(root, args, Given::default())
}

fn ask_with(root: &Path, args: &[&str], given: Given) -> Result<Vec<String>, Refusal> {
    let answer = run(root, args, given).map_err(|error| cannot_start(&error))?;
    if answer.is_success {
        return Ok(answer.entries());
    }
    Err(Refusal(format!("codemap: git {} failed ({})", args[0], answer.stderr)))
}

struct Listed {
    tracked: Vec<String>,
    untracked: Vec<String>,
}

fn list_files(root: &Path, with_tracked: bool) -> Result<Listed, Refusal> {
    let mut args = vec!["ls-files", "-t", "--others", "--exclude-standard", "-z"];
    if with_tracked {
        args.push("--cached");
    }
    let (untracked, tracked): (Vec<_>, Vec<_>) =
        ask(root, &args)?.into_iter().partition(|entry| entry.starts_with("? "));
    let paths = |entries: Vec<String>| {
        entries.iter().filter_map(|entry| entry.get("? ".len()..)).map(str::to_owned).collect()
    };
    Ok(Listed { tracked: paths(tracked), untracked: paths(untracked) })
}

/// The records of `git diff --name-status`, in which new files count too.
fn read_differences(
    root: &Path,
    commit: &str,
    folder: &str,
    untracked: &[String],
) -> Result<Vec<String>, Refusal> {
    let args = [
        "diff",
        "--name-status",
        "-z",
        "--find-renames=50%",
        "-l1000",
        "--no-ext-diff",
        "--ignore-submodules=dirty",
        commit,
    ];
    let index = git::folder_of_repository(root).map(|folder| folder.join("index"));
    let Some(index) = index.filter(|_| !untracked.is_empty()) else { return ask(root, &args) };
    let scratch = tempfile::Builder::new()
        .prefix("codemap-git-")
        .tempdir()
        .and_then(|scratch| copy_index(&index, &scratch.path().join("index")).map(|()| scratch))
        .map_err(|error| Refusal(format!("codemap: can't copy the index of Git: {error}")))?;
    let copy = scratch.path().join("index");
    let mut entries = String::new();
    for path in untracked {
        // Git reads such a file from the disk, so any object ID will do.
        let slash = if folder.is_empty() { "" } else { "/" };
        entries.extend(["100644 ", commit, "\t", folder, slash, path, "\0"]);
    }
    let given = Given { index: Some(&copy), input: entries.as_bytes() };
    ask_with(root, &["update-index", "-z", "--index-info"], given)?;
    ask_with(root, &args, Given { index: Some(&copy), input: b"" })
}

fn copy_index(index: &Path, copy: &Path) -> std::io::Result<()> {
    let Ok(written) = fs::metadata(index).and_then(|found| found.modified()) else {
        // Before the first `git add`.
        return Ok(());
    };
    fs::copy(index, copy)?;
    // https://git-scm.com/docs/racy-git: a newer index hides edits.
    let seconds = written.duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs();
    let written = SystemTime::UNIX_EPOCH + Duration::from_secs(seconds);
    let times = FileTimes::new().set_modified(written).set_accessed(written);
    File::options().write(true).open(copy)?.set_times(times)
}

/// On a disk that ignores case or the form of Unicode, Git doesn't notice a
/// rename that changes nothing else.
fn join_respelled(
    files: Vec<ChangedFile>,
    at_commit: &[String],
    on_disk: &[String],
) -> Vec<ChangedFile> {
    let moved = moved_paths(&files);
    let known = |paths: &mut dyn Iterator<Item = &String>| paths.cloned().collect();
    let (moved_from, moved_to): (FxHashSet<String>, FxHashSet<String>) =
        (known(&mut moved.keys()), known(&mut moved.values()));
    let gone = by_fold(at_commit, on_disk, &moved_from);
    let added = by_fold(on_disk, at_commit, &moved_to);
    let respelled: IndexMap<&str, &str> = gone
        .iter()
        .filter_map(|(folded, before)| match (&before[..], added.get(folded).map(Vec::as_slice)) {
            ([before], Some([after])) => Some((*before, *after)),
            _ => None,
        })
        .collect();
    let names_now: FxHashSet<&str> = respelled.values().copied().collect();
    let is_joined = |file: &ChangedFile| {
        file.before.as_deref().is_some_and(|path| respelled.contains_key(path))
            || file.after.as_deref().is_some_and(|path| names_now.contains(path))
    };
    let mut joined: Vec<ChangedFile> = files.into_iter().filter(|file| !is_joined(file)).collect();
    joined.extend(respelled.iter().map(|(before, after)| ChangedFile {
        before: Some((*before).to_owned()),
        after: Some((*after).to_owned()),
    }));
    joined
}

fn by_fold<'a>(
    paths: &'a [String],
    except: &[String],
    also: &FxHashSet<String>,
) -> IndexMap<String, Vec<&'a str>> {
    let known: FxHashSet<&String> = except.iter().chain(also).collect();
    let rest: IndexSet<&String> = paths.iter().filter(|path| !known.contains(path)).collect();
    let mut groups: IndexMap<String, Vec<&str>> = IndexMap::new();
    for path in rest {
        groups.entry(fold(path)).or_default().push(path);
    }
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(before: &str, after: &str) -> ChangedFile {
        let path = |path: &str| (!path.is_empty()).then(|| path.to_owned());
        ChangedFile { before: path(before), after: path(after) }
    }

    fn join(files: &[ChangedFile], at_commit: &[&str], on_disk: &[&str]) -> Vec<ChangedFile> {
        let owned =
            |paths: &[&str]| paths.iter().map(|path| (*path).to_owned()).collect::<Vec<_>>();
        join_respelled(files.to_vec(), &owned(at_commit), &owned(on_disk))
    }

    #[test]
    fn a_name_that_only_changed_its_spelling_is_a_rename() {
        for (before, after) in [
            ("src/bad.ts", "src/Bad.ts"),
            ("src/Old/bad.ts", "src/old/bad.ts"),
            ("src/caf\u{e9}.ts", "src/cafe\u{301}.ts"),
            ("src/cafe\u{301}.ts", "src/CAF\u{c9}.ts"),
        ] {
            let same = "src/same.ts";
            assert_eq!(join(&[], &[before, same], &[after, same]), [file(before, after)]);
        }
    }

    #[test]
    fn a_file_that_is_gone_and_one_that_is_new_are_joined() {
        let (before, after) = ("src/bad.ts", "src/Bad.ts");
        let other = file("x.ts", "x.ts");
        assert_eq!(
            join(
                &[file("", after), other.clone(), file(before, "")],
                &[before, "x.ts"],
                &[after, "x.ts"],
            ),
            [other, file(before, after)]
        );
    }

    #[test]
    fn nothing_is_joined_that_isnt_clear() {
        for (at_commit, on_disk) in [
            (&["a.ts"][..], &["A.ts", "A.TS"][..]),
            (&["a.ts", "A.ts"], &["A.TS"]),
            (&["a.ts"], &["a.ts", "A.ts"]),
            (&["a.ts", "A.ts"], &["A.ts"]),
        ] {
            assert_eq!(join(&[], at_commit, on_disk), []);
        }
    }

    #[test]
    fn a_rename_that_git_found_stays() {
        let files = [file("a.ts", "b.ts"), file("c.ts", "D.ts")];
        assert_eq!(join(&files, &["a.ts", "c.ts", "d.ts"], &["A.ts", "b.ts", "D.ts"]), files);
    }
}
