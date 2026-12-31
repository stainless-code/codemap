//! What Git says about a project. It is asked with its own program, so that
//! its version and its settings count.

use std::env;
use std::io::{self, BufRead, BufReader, ErrorKind, Read, Write};
use std::iter;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::LazyLock;

use codemap_text::js;
use regex::Regex;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::paths::{self, FileState};
use crate::{PINNED, Refusal, program};

/// They name a repository, for example in a hook. Ours is the one of the project.
const REPOSITORY_VARIABLES: [&str; 11] = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_PREFIX",
    "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_NAMESPACE",
    "GIT_SHALLOW_FILE",
    "GIT_GRAFT_FILE",
];

/// The folder with `.git`, from here on upwards.
pub fn find_top(folder: &Path) -> Option<PathBuf> {
    folder.ancestors().find(|folder| codemap_disk::exists(&folder.join(".git"))).map(Path::to_owned)
}

/// The checkout that `path` belongs to, if it isn't that of `root`: another
/// worktree, or a repository in the project.
pub fn other_checkout(root: &Path, path: &str) -> Option<PathBuf> {
    let root = paths::canonical(root);
    let path = paths::canonical(&paths::resolve(&root, path));
    let folders = path.ancestors().take_while(|folder| *folder != root);
    let checkout = folders.into_iter().find(|folder| codemap_disk::exists(&folder.join(".git")))?;
    (find_top(&root).as_deref() != Some(checkout)).then(|| checkout.to_owned())
}

/// Whether both are worktrees of one repository.
pub fn share_repository(one: &Path, other: &Path) -> bool {
    let common = |folder| common_folder(folder).map(|common| paths::canonical(&common));
    common(one) == common(other)
}

/// How a checkout stands to the repository of a project.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kinship {
    /// `git worktree list` names it.
    Worktree,
    /// It says that it is one, but Git looks for it in another place.
    Moved,
    None,
}

/// `top` is the folder with `.git`. Anybody can write such a file that leads to any
/// repository, so that of Git has to lead back. Git itself doesn't start for this.
pub fn kinship(project: &Path, top: &Path) -> Kinship {
    let git = top.join(".git");
    let own = folder_of_repository(top).map(|folder| paths::canonical(&folder));
    let common = common_folder(project).map(|folder| paths::canonical(&folder));
    let (Some(own), Some(common)) = (own, common) else { return Kinship::None };
    if codemap_disk::is_dir(&git) {
        return if own == common && !is_bare(&common) { Kinship::Worktree } else { Kinship::None };
    }
    if own.parent() != Some(&common.join("worktrees")) {
        return Kinship::None;
    }
    let back = codemap_disk::read_to_string(&own.join("gitdir"));
    let leads_back = back.is_ok_and(|back| {
        paths::canonical(&own.join(back.trim_ascii_end())) == paths::canonical(&git)
    });
    if leads_back { Kinship::Worktree } else { Kinship::Moved }
}

/// Tells a checkout from another one that takes its place.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Identity {
    top: PathBuf,
    /// Nothing if any `.git` will do.
    state: Option<GitState>,
}

/// Of `.git`. A folder changes with everything that Git does, so only its number
/// counts. A file has the number of an earlier one on some disks, but another time.
#[cfg(unix)]
type GitState = (u64, u64, Option<(i64, i64)>);
#[cfg(not(unix))]
type GitState = (Option<std::time::SystemTime>, Option<std::time::SystemTime>);

impl Identity {
    /// `top` is the folder with `.git`.
    pub fn of(top: &Path) -> Option<Self> {
        let git = top.join(".git");
        let found = codemap_disk::metadata(&git).ok()?;
        // If Git can't delete all files of a worktree, it still forgets it.
        if !folder_of_repository(top).is_some_and(|folder| codemap_disk::is_dir(&folder)) {
            return None;
        }
        #[cfg(unix)]
        let state = {
            use std::os::unix::fs::MetadataExt;
            let time = (!found.is_dir()).then(|| (found.ctime(), found.ctime_nsec()));
            (found.dev(), found.ino(), time)
        };
        #[cfg(not(unix))]
        let state =
            (found.created().ok(), if found.is_dir() { None } else { found.modified().ok() });
        Some(Self { top: top.to_owned(), state: Some(state) })
    }

    /// For a project that isn't compared with another one, but can be gone: a second
    /// worktree, whose `.git` is a file.
    pub fn of_second_worktree(project: &Path) -> Option<Self> {
        let top = find_top(project)?;
        codemap_disk::is_file(&top.join(".git")).then_some(Self { top, state: None })
    }

    pub fn top(&self) -> &Path {
        &self.top
    }

    pub fn is_there(&self) -> bool {
        match &self.state {
            Some(_) => Self::of(&self.top).as_ref() == Some(self),
            None => Self::of(&self.top).is_some(),
        }
    }
}

/// Then the folder with `.git` has no files, only the worktrees beside it.
fn is_bare(common: &Path) -> bool {
    static BARE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?im)^\s*bare\s*=\s*true\b").expect("a valid pattern"));
    ["config", "config.worktree"].iter().any(|file| {
        codemap_disk::read_to_string(&common.join(file)).is_ok_and(|text| BARE.is_match(&text))
    })
}

/// A repository that is only named by variables, for a folder without one.
fn named_repository(folder: &Path) -> Option<[(&'static str, PathBuf); 2]> {
    let read = |name| env::var_os(name).filter(|value| !value.is_empty());
    let (git_dir, work_tree) = (read("GIT_DIR")?, read("GIT_WORK_TREE")?);
    find_top(folder)
        .is_none()
        .then(|| [("GIT_DIR", folder.join(git_dir)), ("GIT_WORK_TREE", folder.join(work_tree))])
}

/// Whether nothing but variables leads to the repository. Then Git reads its rules in
/// other places than usual.
pub(crate) fn is_only_named(folder: &Path) -> bool {
    named_repository(folder).is_some()
}

/// If not, Git has nothing to say, and starting it takes longer than this.
fn may_have_repository(folder: &Path) -> bool {
    env::var_os("GIT_DIR").is_some() || find_top(folder).is_some()
}

pub fn command(folder: &Path) -> Command {
    let mut git = program::command("git");
    git.current_dir(folder).env("LC_ALL", "C").env("LANG", "C").stdin(Stdio::null());
    for name in REPOSITORY_VARIABLES.iter().chain(&[PINNED]) {
        git.env_remove(name);
    }
    git.envs(named_repository(folder).into_iter().flatten());
    git
}

/// The answer of a short question, or nothing if Git fails.
pub fn ask(folder: &Path, args: &[&str]) -> Option<String> {
    if !may_have_repository(folder) {
        return None;
    }
    let output = command(folder).args(args).output().ok()?;
    let answer = String::from_utf8_lossy(&output.stdout);
    let answer = js::trim(&answer);
    (output.status.success() && !answer.is_empty()).then(|| answer.to_owned())
}

/// `""` without a repository, or without a commit.
pub fn head(folder: &Path) -> String {
    ask(folder, &["rev-parse", "HEAD"]).unwrap_or_default()
}

/// How much of its history a clone has. One that leaves something out would
/// download it, commit by commit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LocalHistory {
    Contents,
    /// Without the contents of old files.
    Names,
    /// Without the lists of old files.
    Commits,
}

pub fn local_history(folder: &Path) -> LocalHistory {
    static FILTER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"(?im)^\s*partialclonefilter\s*=\s*"?([^\s"]+)"#).expect("a valid pattern")
    });
    let config =
        common_folder(folder).and_then(|common| codemap_disk::read(&common.join("config")).ok());
    // Git works without this file, and reports one that it can't read.
    let config = config.unwrap_or_default();
    let config = String::from_utf8_lossy(&config);
    let mut filters = FILTER.captures_iter(&config).peekable();
    if filters.peek().is_none() {
        LocalHistory::Contents
    } else if filters.all(|filter| filter[1].starts_with("blob:")) {
        LocalHistory::Names
    } else {
        LocalHistory::Commits
    }
}

/// What Git can say about a file that isn't there.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Past {
    Known,
    Unknown,
    /// Without a repository, a commit or the whole history, nobody can tell.
    Unclear,
}

/// Whether there are or were files with these paths, from here or from the top of
/// the repository, in the same order. However many there are, Git starts at most
/// three times.
pub fn pasts_of(folder: &Path, paths: &[&str]) -> Vec<Past> {
    let Some(top) = work_tree(folder) else { return vec![Past::Unclear; paths.len()] };
    let mut pasts: Vec<Past> = paths
        .iter()
        .map(|path| match path {
            path if codemap_disk::exists(&top.join(path)) => Past::Known,
            // What was in a submodule, only the submodule knows.
            path if other_checkout(folder, path).is_some() => Past::Unclear,
            _ => Past::Unknown,
        })
        .collect();
    let mut search = Search::default();
    for (index, path) in paths.iter().enumerate() {
        if pasts[index] == Past::Unknown {
            let here = paths::in_project(&top, &folder.join(path).to_string_lossy());
            search.add(index, [here, paths::normal(path)]);
        }
    }
    if search.open.is_empty() {
        return pasts;
    }
    let is_sure = has_whole_history(folder) && search.run(folder);
    for (index, past) in pasts.iter_mut().enumerate().filter(|(_, past)| **past == Past::Unknown) {
        if !search.open.contains(&index) {
            *past = Past::Known;
        } else if !is_sure {
            *past = Past::Unclear;
        }
    }
    pasts
}

/// Asking for a commit that isn't here would download it.
fn has_whole_history(folder: &Path) -> bool {
    local_history(folder) != LocalHistory::Commits
        && ask(folder, &["rev-parse", "--is-shallow-repository", "HEAD"])
            .is_some_and(|answer| answer.starts_with("false\n"))
}

fn work_tree(folder: &Path) -> Option<PathBuf> {
    find_top(folder).or_else(|| named_repository(folder).map(|[_, (_, work_tree)]| work_tree))
}

/// Looks in the history for paths, until it has them all.
#[derive(Default)]
struct Search {
    /// From the top of the repository, each with the paths that can mean it.
    names: FxHashMap<String, Vec<usize>>,
    /// Paths that no commit had so far.
    open: FxHashSet<usize>,
}

impl Search {
    fn add(&mut self, path: usize, names: [String; 2]) {
        self.open.insert(path);
        for name in names {
            let is_outside = name.starts_with("../") || Path::new(&name).has_root();
            if !name.is_empty() && !is_outside {
                self.names.entry(name).or_default().push(path);
            }
        }
    }

    /// Whether Git could look at everything that is still open.
    ///
    /// Git compares each file with each path that it is asked for. So with many of
    /// them it is faster to read all names, and most changes are in the latest
    /// commits.
    fn run(&mut self, folder: &Path) -> bool {
        /// With 1,000 paths and 21,000 commits: 10 s with a filter, 2 s without.
        const FEW: usize = 200;
        if self.names.len() > FEW {
            self.read(Self::log(folder).arg("--max-count=1000"), "");
        }
        let Self { names, open } = &*self;
        let is_open = |name: &&String| names[*name].iter().any(|index| open.contains(index));
        let names: Vec<&String> = names.keys().filter(is_open).collect();
        if names.is_empty() {
            return true;
        }
        if names.len() > FEW {
            return self.read(&mut Self::log(folder), "");
        }
        // A line can't hold a name with a line break.
        let (in_arguments, in_lines): (Vec<_>, Vec<_>) = names
            .into_iter()
            .map(|name| format!(":(top,literal){name}"))
            .partition(|spec| spec.contains('\n'));
        let mut git = Self::log(folder);
        git.args(["--stdin", "--"]).args(in_arguments);
        let in_lines: String = in_lines.iter().flat_map(|spec| [spec, "\n"]).collect();
        self.read(&mut git, &format!("--\n{in_lines}"))
    }

    /// The names of all files that a commit changed, the latest first.
    fn log(folder: &Path) -> Command {
        let mut git = command(folder);
        // Without the full history, Git leaves out a side branch that made a file
        // and deleted it. `-c` adds what only a merge has.
        git.args(["-c", "diff.relative=false", "-c", "log.showRoot=true", "log", "--all"])
            .args(["--full-history", "-c", "--name-only", "--no-renames", "--format=", "-z"])
            .args(["--no-show-signature", "--no-ext-diff"])
            .env("GIT_LITERAL_PATHSPECS", "0");
        git
    }

    /// Whether Git came to an end, or has shown them all.
    fn read(&mut self, git: &mut Command, input: &str) -> bool {
        let git = git.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        let Ok(mut git) = git.spawn() else { return false };
        let (Some(mut stdin), Some(output)) = (git.stdin.take(), git.stdout.take()) else {
            unreachable!("both are pipes");
        };
        // Git reads all of it before it answers. If it ends early, it has no answer.
        drop(stdin.write_all(input.as_bytes()));
        drop(stdin);
        let mut names = BufReader::new(output).split(0);
        while !self.open.is_empty()
            && let Some(Ok(name)) = names.next()
        {
            let name = String::from_utf8_lossy(name.strip_prefix(b"\n").unwrap_or(&name));
            let folders = name.rmatch_indices('/').map(|(slash, _)| &name[..slash]);
            for name in iter::once(&*name).chain(folders) {
                for index in self.names.get(name).into_iter().flatten() {
                    self.open.remove(index);
                }
            }
        }
        if self.open.is_empty() {
            drop(git.kill());
            drop(git.wait());
            return true;
        }
        git.wait().is_ok_and(|status| status.success())
    }
}

/// Changes whenever Git adds, commits or switches. Nothing without a repository.
pub(crate) fn state(folder: &Path) -> Option<[Option<FileState>; 3]> {
    let git_dir = folder_of_repository(folder)?;
    Some(["index", "HEAD", "logs/HEAD"].map(|name| paths::state_of(&git_dir.join(name))))
}

/// Where Git keeps the index and `HEAD` of a working tree.
pub fn folder_of_repository(folder: &Path) -> Option<PathBuf> {
    if let Some([(_, git_dir), _]) = named_repository(folder) {
        return Some(git_dir);
    }
    let top = find_top(folder)?;
    let path = top.join(".git");
    if codemap_disk::is_dir(&path) {
        return Some(path);
    }
    let link = codemap_disk::read_to_string(&path).ok()?;
    Some(top.join(link.strip_prefix("gitdir: ")?.trim_ascii_end()))
}

/// Where all worktrees of a repository keep what they share.
pub(crate) fn common_folder(folder: &Path) -> Option<PathBuf> {
    let git_dir = folder_of_repository(folder)?;
    let common = codemap_disk::read_to_string(&git_dir.join("commondir"));
    Some(common.map_or_else(|_| git_dir.clone(), |common| git_dir.join(common.trim_ascii())))
}

/// The folders of repositories that the one of `folder` only refers to.
pub(crate) fn list_submodules(folder: &Path) -> Vec<String> {
    list_with_mode(folder, b"160000 ")
}

/// The symbolic links that it tracks below `folder`.
pub fn list_links(folder: &Path) -> Vec<String> {
    list_with_mode(folder, b"120000 ")
}

fn list_with_mode(folder: &Path, mode: &[u8]) -> Vec<String> {
    let listed = command(folder).args(["ls-files", "--stage", "-z"]).output();
    let listed = listed.map_or_else(|_| Vec::new(), |output| output.stdout);
    // `160000 <hash> <stage>\t<path>`
    let wanted = listed.split(|byte| *byte == 0).filter(|record| record.starts_with(mode));
    let paths = wanted.filter_map(|record| record.splitn(2, |byte| *byte == b'\t').nth(1));
    paths.map(|path| String::from_utf8_lossy(path).into_owned()).collect()
}

/// The same for a project, without asking Git where there are none.
pub fn submodules_of(root: &Path) -> Vec<String> {
    // Git writes this file for the first one.
    let has_some = codemap_disk::exists(&root.join(".gitmodules"));
    if has_some { list_submodules(root) } else { Vec::new() }
}

pub(crate) fn tracks_files_in(folder: &Path) -> bool {
    let started = command(folder)
        .args(["ls-files", "-z", "--", "."])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let Ok(mut git) = started else { return false };
    let has_one = git.stdout.take().is_some_and(|mut names| names.read_exact(&mut [0]).is_ok());
    // One name was enough.
    drop(git.kill());
    drop(git.wait());
    has_one
}

/// The files below `folder` that differ between two commits. Nothing if Git
/// doesn't know one of them.
pub fn changed_between(folder: &Path, from: &str, to: &str) -> Option<Vec<String>> {
    if from == to {
        return Some(Vec::new());
    }
    let output = command(folder)
        .args(["diff", "--name-only", "-z", "--no-renames", "--relative"])
        .arg(format!("{from}..{to}"))
        .output()
        .ok()?;
    let paths = output.stdout.split(|byte| *byte == 0).filter(|path| !path.is_empty());
    let paths = paths.map(|path| String::from_utf8_lossy(path).into_owned()).collect();
    output.status.success().then_some(paths)
}

/// Those of these paths that a rule of Git ignores, also if they aren't there yet
/// or if Git tracks them all the same. Each with the file that has the rule, if
/// that is below `root`, which is a real path.
pub fn ignored(root: &Path, paths: &[&str]) -> FxHashMap<String, Option<String>> {
    ask_what_is_ignored(root, paths).unwrap_or_default()
}

fn ask_what_is_ignored(root: &Path, paths: &[&str]) -> Option<FxHashMap<String, Option<String>>> {
    if !may_have_repository(root) {
        return None;
    }
    let top = find_top(root).map(|top| paths::canonical(&top));
    let mut git = command(root);
    let git = git.args(["check-ignore", "--no-index", "-v", "-z", "--stdin"]);
    let git = git.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    let mut started = git.spawn().ok()?;
    let mut stdin = started.stdin.take()?;
    let input = paths.join("\0");
    // Git answers while it still reads.
    let write = move || drop(stdin.write_all(input.as_bytes()));
    let ((), output) = codemap_disk::both(write, || started.wait_with_output());
    let output = String::from_utf8_lossy(&output.ok()?.stdout).into_owned();
    let parts: Vec<&str> = output.split('\0').collect();
    let below = |file: &str| {
        let file =
            top.as_ref()?.join(file).strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/");
        Some(file)
    };
    // The file with the rule, its line, the rule and the path. `!` takes one back.
    let (ignored, _) = parts.as_chunks();
    let ignored = ignored.iter().filter(|[_, _, rule, _]| !rule.starts_with('!'));
    Some(ignored.map(|[file, _, _, path]| ((*path).to_owned(), below(file))).collect())
}

/// What a file below `folder` holds in a commit, as Git has stored it.
pub fn read_at(folder: &Path, commit: &str, path: &str) -> io::Result<Vec<u8>> {
    let output =
        command(folder).args(["cat-file", "blob"]).arg(format!("{commit}:./{path}")).output()?;
    if output.status.success() { Ok(output.stdout) } else { Err(ErrorKind::NotFound.into()) }
}

/// Tracked files, and new ones that Git doesn't ignore. Of the new ones, those
/// in an excluded folder are left out. Nothing without a repository.
pub fn list_files(root: &Path, excluded: &[String]) -> Result<Option<FxHashSet<String>>, Refusal> {
    list(root, &["--cached", "--others", "--exclude-standard"], excluded)
}

/// Fast, because Git reads them from its index.
pub fn list_tracked_files(root: &Path) -> Result<Option<FxHashSet<String>>, Refusal> {
    list(root, &["--cached"], &[])
}

/// Git looks for them in every folder.
pub fn list_new_files(root: &Path) -> Result<Option<FxHashSet<String>>, Refusal> {
    list(root, &["--others", "--exclude-standard"], &[])
}

/// Those that a sparse checkout leaves out.
pub fn files_not_checked_out(root: &Path) -> Vec<String> {
    let is_sparse = folder_of_repository(root)
        .is_some_and(|dir| codemap_disk::exists(&dir.join("info/sparse-checkout")));
    if !is_sparse {
        return Vec::new();
    }
    let listed = command(root).args(["ls-files", "-t", "-z"]).output();
    let listed = listed.map_or_else(|_| Vec::new(), |output| output.stdout);
    listed
        .split(|byte| *byte == 0)
        // Git marks them with an S.
        .filter_map(|record| record.strip_prefix(b"S "))
        .map(|path| String::from_utf8_lossy(path).into_owned())
        .filter(|path| !codemap_disk::exists(&root.join(path)))
        .collect()
}

fn list(
    root: &Path,
    which: &[&str],
    excluded: &[String],
) -> Result<Option<FxHashSet<String>>, Refusal> {
    if !may_have_repository(root) {
        return Ok(None);
    }
    // The TypeScript version keeps the variables here.
    let listed = program::command("git")
        .arg("ls-files")
        .args(which)
        .args(["-t", "-z"])
        .current_dir(root)
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .output();
    let output = match listed {
        Ok(output) => output,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(Refusal(format!("git ls-files failed: {error}"))),
    };
    if !output.status.success() {
        let reason = String::from_utf8_lossy(&output.stderr);
        let is_outside = reason.contains("not a git repository")
            || reason.contains("this operation must be run in a work tree");
        return if is_outside {
            Ok(None)
        } else {
            Err(Refusal(format!("git ls-files failed: {}", js::trim(&reason))))
        };
    }
    let mut files = FxHashSet::default();
    for record in output.stdout.split(|byte| *byte == 0) {
        let Some((kind, path)) = record.split_at_checked(2) else { continue };
        let path = String::from_utf8_lossy(path);
        let is_left_out = kind == b"? " && paths::is_excluded(&path, excluded);
        if !(is_left_out || path.is_empty()) {
            files.insert(path.into_owned());
        }
    }
    Ok(Some(files))
}
