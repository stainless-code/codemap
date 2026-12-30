//! Reads the changes of all files from `git log`.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::thread;

use codemap_project::git::{self, LocalHistory};
use codemap_project::{DiskSpelling, fold, paths};
use codemap_text::js;
use rustc_hash::{FxHashMap, FxHashSet};
use unicode_normalization::UnicodeNormalization;

use super::{Row, computed_now};

const MIN_COMMITS_FOR_TREND: usize = 4;
/// The TypeScript version gives up on a longer log.
const MAX_LOG: u64 = 64 * 1024 * 1024;

pub(super) enum Outcome {
    Read(History),
    NoRepository,
    Unavailable(String),
    Failed { reason: String, is_since_unknown: bool },
}

pub(super) struct History {
    pub(super) head: String,
    /// Of the last commit, counted from 1970.
    pub(super) day: i64,
    files: FxHashMap<String, Commits>,
    pub(super) detail: Detail,
}

#[derive(Default)]
struct Commits {
    seconds: Vec<i64>,
    lines: Lines,
}

/// Nothing for a file that Git treats as binary, or without `--numstat`.
struct Lines(Option<(f64, f64)>);

impl Default for Lines {
    fn default() -> Self {
        Self(Some((0.0, 0.0)))
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Detail {
    Contents,
    Names,
    Commits,
    NoLines,
}

impl Detail {
    pub(super) fn of(root: &Path, counts_lines: bool) -> Self {
        match git::local_history(root) {
            LocalHistory::Commits => Self::Commits,
            _ if !counts_lines => Self::NoLines,
            LocalHistory::Contents => Self::Contents,
            LocalHistory::Names => Self::Names,
        }
    }
}

/// The last commit, with its day.
pub(super) fn head(root: &Path) -> Option<(String, i64)> {
    let head = git::ask(root, &["rev-list", "-1", "--timestamp", "HEAD"])?;
    let (time, commit) = head.split_once(' ')?;
    Some((commit.to_owned(), day_of(time.parse().unwrap_or(0))))
}

/// The files that the commits between two others have changed. Nothing if Git
/// doesn't know one of them.
pub(super) fn changed_since(
    root: &Path,
    commit: &str,
    head: &str,
    counted: &FxHashSet<String>,
) -> Option<Vec<String>> {
    let top = find_top(root).ok()?;
    // Also what only the old one has, after a switch to another branch.
    let range = format!("{commit}...{head}");
    let log = Log { root, top: &top, range: &range, counted, reads_only_counted: false };
    let files = log.read(Detail::NoLines).ok()?;
    Some(files.into_keys().collect())
}

/// Files that Git is asked for by name. With more, reading the whole history is
/// faster.
const MOST_NAMES: usize = 30;

/// Only the files in `counted` get rows. `is_part` says that these are few of
/// the project.
pub(super) fn read(
    root: &Path,
    since: Option<&str>,
    counts_lines: bool,
    counted: &FxHashSet<String>,
    is_part: bool,
) -> Outcome {
    let top = match find_top(root) {
        Ok(top) => top,
        Err(outcome) => return outcome,
    };
    let (head, day) = head(root).unwrap_or_default();
    let mut detail = Detail::of(root, counts_lines);
    let start = if head.is_empty() { "HEAD" } else { &head };
    let range = since.map_or_else(|| start.to_owned(), |since| format!("{since}..{start}"));
    let reads_only_counted = is_part && counted.len() <= MOST_NAMES;
    let log = Log { root, top: &top, range: &range, counted, reads_only_counted };
    loop {
        let files =
            if detail == Detail::Commits { Ok(FxHashMap::default()) } else { log.read(detail) };
        match files {
            Ok(_) if head.is_empty() => {
                return Outcome::Failed {
                    reason: "HEAD is gone".to_owned(),
                    is_since_unknown: false,
                };
            }
            Ok(files) => {
                return Outcome::Read(History { head, day, files, detail });
            }
            Err(reason) if lacks_objects(&reason) => {
                detail = if detail == Detail::Contents { Detail::Names } else { Detail::Commits };
            }
            Err(reason) => {
                let is_since_unknown = since.is_some_and(|since| {
                    let commit = format!("{since}^{{commit}}");
                    git::ask(root, &["rev-parse", "--verify", "--end-of-options", &commit])
                        .is_none()
                });
                return Outcome::Failed { reason, is_since_unknown };
            }
        }
    }
}

fn find_top(root: &Path) -> Result<PathBuf, Outcome> {
    let asked = git::command(root).args(["rev-parse", "--show-toplevel"]).output();
    let output = asked.map_err(|error| Outcome::Unavailable(error.to_string()))?;
    let top = String::from_utf8_lossy(&output.stdout);
    let top = js::trim(&top);
    if output.status.success() && !top.is_empty() {
        return Ok(PathBuf::from(top));
    }
    let reason = String::from_utf8_lossy(&output.stderr);
    let reason = js::trim(&reason);
    // With a folder behind it, the repository is only out of reach for now.
    let is_out_of_reach = reason
        .split_once("not a git repository:")
        .is_some_and(|(_, folder)| !js::trim(folder).is_empty());
    let is_outside = reason.contains("not a git repository")
        || reason.contains("this operation must be run in a work tree");
    Err(if is_outside && !is_out_of_reach {
        Outcome::NoRepository
    } else if reason.is_empty() {
        Outcome::Unavailable("git rev-parse failed".to_owned())
    } else {
        Outcome::Unavailable(reason.to_owned())
    })
}

/// Git says so in a clone that left something out.
fn lacks_objects(reason: &str) -> bool {
    static MISSING: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r"could not fetch [0-9a-f]+ from promisor remote|unable to read (?:tree |sha1 file of .*)?\(?[0-9a-f]{40}|failed to unpack tree object|not a tree object",
        )
        .expect("a valid pattern")
    });
    MISSING.is_match(reason)
}

struct Log<'a> {
    root: &'a Path,
    top: &'a Path,
    range: &'a str,
    counted: &'a FxHashSet<String>,
    reads_only_counted: bool,
}

impl Log<'_> {
    /// What Git looks at, one in each line.
    fn places(&self, prefix: &str) -> String {
        if !self.reads_only_counted {
            return if prefix.is_empty() { ".".to_owned() } else { format!(":(literal){prefix}") };
        }
        let ignores_case = DiskSpelling::of(self.root).is_some();
        let mut places: Vec<String> = self
            .counted
            .iter()
            .flat_map(|path| {
                let path =
                    if prefix.is_empty() { path.clone() } else { format!("{prefix}/{path}") };
                if !ignores_case {
                    return vec![format!(":(literal){path}")];
                }
                // Git can hold an accent in another form than the disk.
                let forms = [path.nfc().collect(), path.nfd().collect(), path];
                forms.map(|form: String| format!(":(icase,literal){form}")).to_vec()
            })
            .collect();
        places.sort_unstable();
        places.dedup();
        places.join("\n")
    }

    fn read(&self, detail: Detail) -> Result<FxHashMap<String, Commits>, String> {
        let changes = if detail == Detail::Contents { "--numstat" } else { "--name-status" };
        let prefix = paths::below(&paths::canonical(self.top), &paths::canonical(self.root))
            .unwrap_or_default();
        let mut git = git::command(self.top)
            .args(["-c", "core.quotepath=off", "log", "--no-renames"])
            // Without it Git skips the side of a merge that ended with the same files.
            .arg("--full-history")
            .args([changes, "--format=COMMIT %H %ct", self.range, "--stdin"])
            // Otherwise Git downloads what a partial clone lacks, commit by commit.
            .env("GIT_NO_LAZY_FETCH", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|error| error.to_string())?;
        if let Some(mut input) = git.stdin.take() {
            // Git that ends early closes its input, and its answer tells the rest.
            drop(input.write_all(format!("--\n{}\n", self.places(&prefix)).as_bytes()));
        }
        let mut errors = git.stderr.take().expect("it is a pipe");
        let reason = thread::spawn(move || {
            let mut reason = Vec::new();
            drop(errors.read_to_end(&mut reason));
            reason
        });
        let mut log = BufReader::new(git.stdout.take().expect("it is a pipe").take(MAX_LOG + 1));
        let files = self.changes(&mut log, &prefix);
        let is_too_long = log.get_ref().limit() == 0;
        if is_too_long {
            drop(git.kill());
        }
        let status = git.wait().map_err(|error| error.to_string())?;
        let reason = reason.join().expect("reading doesn't panic");
        if is_too_long || !status.success() {
            let reason = String::from_utf8_lossy(&reason);
            let reason = js::trim(&reason);
            return Err(if reason.is_empty() { "unknown" } else { reason }.to_owned());
        }
        files.map_err(|error| error.to_string())
    }

    fn changes(
        &self,
        log: &mut impl BufRead,
        prefix: &str,
    ) -> std::io::Result<FxHashMap<String, Commits>> {
        // Git can spell a name differently than the disk.
        let respelled: Option<FxHashMap<String, &String>> = DiskSpelling::of(self.root)
            .map(|_| self.counted.iter().map(|path| (fold(path), path)).collect());
        let mut files: FxHashMap<String, Commits> = FxHashMap::default();
        let mut seconds = 0;
        let mut line = Vec::new();
        loop {
            line.clear();
            if log.read_until(b'\n', &mut line)? == 0 {
                return Ok(files);
            }
            let text = String::from_utf8_lossy(&line);
            let text = text.strip_suffix('\n').unwrap_or(&text);
            if let Some(commit) = text.strip_prefix("COMMIT ") {
                seconds = commit.split(' ').nth(1).and_then(|time| time.parse().ok()).unwrap_or(0);
                continue;
            }
            // `--numstat` writes two columns before the path, `--name-status` one.
            let mut parts = text.splitn(3, '\t');
            let (Some(first), Some(second)) = (parts.next(), parts.next()) else { continue };
            let (path, lines) = match parts.next() {
                Some(path) => (path, first.parse().ok().zip(second.parse().ok())),
                None => (second, None),
            };
            let path = if prefix.is_empty() {
                path
            } else {
                match path.strip_prefix(prefix).and_then(|path| path.strip_prefix('/')) {
                    Some(path) => path,
                    None => continue,
                }
            };
            let path = match &respelled {
                Some(names) if !self.counted.contains(path) => {
                    names.get(&fold(path)).map_or(path, |name| name)
                }
                _ => path,
            };
            if seconds <= 0 || !self.counted.contains(path) {
                continue;
            }
            if !files.contains_key(path) {
                files.insert(path.to_owned(), Commits::default());
            }
            let commits = files.get_mut(path).expect("it was just added");
            commits.seconds.push(seconds);
            commits.lines.0 = commits.lines.0.zip(lines).map(
                |((added, removed), (more, less)): ((f64, f64), (f64, f64))| {
                    (added + more, removed + less)
                },
            );
        }
    }
}

impl Detail {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Contents => "contents",
            Self::Names => "names",
            Self::Commits => "commits",
            Self::NoLines => "no-lines",
        }
    }
}

impl History {
    pub(super) fn lacks_file_lists(&self) -> bool {
        self.detail == Detail::Commits
    }

    pub(super) fn detail(&self) -> &'static str {
        self.detail.name()
    }

    /// In the order of the paths.
    pub(super) fn rows(&self, half_life_days: f64) -> Vec<Row> {
        let computed_at = computed_now();
        let mut rows: Vec<Row> = Vec::with_capacity(self.files.len());
        #[expect(clippy::iter_over_hash_type, reason = "sorted below")]
        for (path, commits) in &self.files {
            let mut seconds = commits.seconds.clone();
            seconds.sort_unstable();
            let days: Vec<i64> = seconds.iter().map(|time| day_of(*time)).collect();
            let (weighted_commits, trend) = weigh(&days, self.day, half_life_days);
            rows.push(Row {
                path: path.clone(),
                commits: number(days.len()),
                weighted_commits,
                trend: trend.map(str::to_owned),
                lines_added: commits.lines.0.map(|(added, _)| added),
                lines_removed: commits.lines.0.map(|(_, removed)| removed),
                last_commit_at: seconds.last().map(|time| js::iso_time(time * 1000)),
                computed_at: computed_at.clone(),
                days: Some(serde_json::to_string(&days).expect("plain numbers")),
            });
        }
        rows.sort_unstable_by(|a, b| a.path.cmp(&b.path));
        rows
    }
}

fn day_of(seconds: i64) -> i64 {
    seconds.div_euclid(86_400)
}

fn number(count: usize) -> f64 {
    u32::try_from(count).map_or(f64::MAX, f64::from)
}

/// A commit counts less the older it is, seen from the last commit.
#[expect(clippy::suboptimal_flops, reason = "the rounding of JavaScript")]
pub(super) fn weigh(days: &[i64], today: i64, half_life_days: f64) -> (f64, Option<&'static str>) {
    let (mut recent, mut older) = (0.0, 0.0);
    for day in days {
        let age = f64::from(u32::try_from(today - day).unwrap_or(0));
        let weight = 0.5_f64.powf(age / half_life_days);
        if age <= half_life_days / 2.0 { recent += weight } else { older += weight }
    }
    let total: f64 = recent + older;
    let trend = match recent / total {
        _ if days.len() < MIN_COMMITS_FOR_TREND || total <= 0.0 => None,
        share if share >= 0.6 => Some("accelerating"),
        share if share <= 0.4 => Some("cooling"),
        _ => Some("stable"),
    };
    // As `Math.round` in JavaScript.
    ((total * 1000.0 + 0.5).floor() / 1000.0, trend)
}
