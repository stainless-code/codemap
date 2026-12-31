//! Reports of a checkout in another folder, such as one on a build server or in
//! a container. The start of their paths has to go.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use codemap_db::rusqlite::{self, Connection};
use codemap_project::{Refusal, git, paths};
use codemap_text::count;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use crate::report::Report;
use crate::{refusal, url};

/// A folder that isn't here, at the start of the paths in a report.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "CoveragePrefix")]
pub struct Prefix {
    pub prefix: String,
    /// How many files of the report are in the index without it.
    pub files: u32,
}

pub(crate) struct Index {
    pub(crate) files: FxHashSet<String>,
    /// The top of the repository, if there is one.
    top: Option<PathBuf>,
    /// From the top of the repository to the project, with a `/` at the end.
    /// Empty if they are the same.
    folder: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Start {
    /// All paths fit without it.
    Clear(Prefix),
    /// Somebody has to say which one it is.
    Unclear(Vec<Prefix>),
}

/// So many of ten files have to be in the index. A report also names files that
/// nobody wants there, such as settings.
const NEARLY_ALL: usize = 9;

impl Index {
    pub(crate) fn read(db: &Connection, root: &Path) -> rusqlite::Result<Self> {
        let files = db
            .prepare("SELECT path FROM files")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        let top = git::find_top(root);
        let folder = top.as_ref().and_then(|top| paths::below(top, root));
        let folder = match folder {
            Some(folder) if !folder.is_empty() => folder + "/",
            _ => String::new(),
        };
        Ok(Self { files, top, folder })
    }

    /// Whether a file belongs to this checkout, although it isn't in the index.
    /// `path` counts from the project.
    pub(crate) fn is_of_checkout(&self, root: &Path, written: &str, path: &str) -> bool {
        let is_in = |folder: &Path| folder.join(path).exists();
        let folders_up = path.split('/').take_while(|part| *part == "..").count();
        if folders_up > 0 {
            folders_up <= self.folder.matches('/').count()
        } else {
            Path::new(written).has_root() || is_in(root) || self.top.as_deref().is_some_and(is_in)
        }
    }

    /// The folder that relative paths count from. A package of a repository names
    /// its files from its own folder, and its report lies in there. `""` is the
    /// project.
    pub(crate) fn folder_of_report(&self, root: &Path, report: &Path, written: &[&str]) -> String {
        let folder = report.parent().and_then(|folder| {
            paths::below(root, folder).or_else(|| paths::below(root, &paths::canonical(folder)))
        });
        let relative: Vec<&str> =
            written.iter().copied().filter(|path| is_relative(path)).collect();
        let is_known = |path: &str| {
            self.files.contains(path)
                || path.strip_prefix(&self.folder).is_some_and(|path| self.files.contains(path))
        };
        let mut most = relative.iter().filter(|path| is_known(path)).count();
        let mut best = "";
        let folder = folder.unwrap_or_default();
        let ends = folder.match_indices('/').map(|(at, _)| at).chain([folder.len()]);
        // The innermost comes last, and wins when both fit.
        for candidate in ends.map(|end| &folder[..end]) {
            let known = relative
                .iter()
                .filter_map(|path| join(candidate, path))
                .filter(|path| self.files.contains(path))
                .count();
            if known > 0 && known >= most {
                (most, best) = (known, candidate);
            }
        }
        best.to_owned()
    }

    /// What the paths have in common, if they are from another checkout.
    pub(crate) fn start_of(&self, written: &[&str]) -> Start {
        let mut fits: Vec<(Prefix, BTreeSet<String>)> = Vec::new();
        let mut closest: Option<Prefix> = None;
        for prefix in common_folders(written) {
            let rests: Vec<&str> =
                written.iter().filter_map(|path| without(path, prefix)).collect();
            let is_top = self.is_top(&rests);
            let own: Vec<&str> = rests.iter().filter_map(|rest| self.own(rest, is_top)).collect();
            let known: BTreeSet<String> = own
                .iter()
                .filter(|path| self.files.contains(**path))
                .map(|path| (*path).to_owned())
                .collect();
            let found = Prefix { prefix: prefix.to_owned(), files: count(known.len()) };
            if found.files == 0 {
                continue;
            }
            if known.len() * 10 >= own.len() * NEARLY_ALL {
                // The top of the repository and the folder of the project can
                // both be the start of the same files.
                if fits.iter().all(|(_, others)| *others != known) {
                    fits.push((found, known));
                }
            } else if closest.as_ref().is_none_or(|closest| closest.files < found.files) {
                closest = Some(found);
            }
        }
        match (fits.len(), fits.pop()) {
            (1, Some((only, _))) => Start::Clear(only),
            (_, Some((last, _))) => {
                Start::Unclear(fits.into_iter().map(|(prefix, _)| prefix).chain([last]).collect())
            }
            (_, None) => Start::Unclear(closest.into_iter().collect()),
        }
    }

    /// Whether some paths count from the top of the repository, because they
    /// name the folder of the project.
    pub(crate) fn is_top(&self, rests: &[&str]) -> bool {
        !self.folder.is_empty() && rests.iter().any(|rest| rest.starts_with(&self.folder))
    }

    /// The path in the project. Other files of its repository have none.
    pub(crate) fn own<'a>(&self, rest: &'a str, is_top: bool) -> Option<&'a str> {
        if is_top { rest.strip_prefix(&self.folder) } else { Some(rest) }
    }
}

/// The path as it stands in the report, with `/`. Some reports have URLs, and some
/// those of Windows on another system.
pub(crate) fn plain(written: &str) -> Cow<'_, str> {
    let is_of_windows = !written.contains('/') || has_drive(written);
    let written: Cow<'_, str> = if is_of_windows && written.contains('\\') {
        written.replace('\\', "/").into()
    } else {
        written.into()
    };
    // Tools that take a URL for a path put a folder before it: `src\file:\C:\a.ts`.
    let path = written
        .split_once("file:/")
        .and_then(|(_, path)| url::to_path(&format!("file:///{}", path.trim_start_matches('/'))))
        .map(|path| path.to_string_lossy().into_owned());
    let Some(path) = path else { return written };
    match path.strip_prefix('/').filter(|rest| has_drive(rest)) {
        Some(rest) => rest.to_owned().into(),
        None => path.into(),
    }
}

impl Report {
    /// A folder that somebody wrote, as the paths of the report have it.
    pub(crate) fn folder(&self, written: &str) -> Result<String, Refusal> {
        let folder = plain(written);
        let folder = match folder.trim_end_matches('/') {
            "" => "/",
            folder => folder,
        };
        if self.files.iter().any(|file| without(&plain(&file.path), folder).is_some()) {
            return Ok(folder.to_owned());
        }
        let first = self.files.first().map(|file| format!(", such as {}", file.path));
        Err(refusal(format!(
            "no path in this report starts with \"{written}\". Pass a folder at the start of its paths{}.",
            first.unwrap_or_default()
        )))
    }
}

/// `C:\`
fn has_drive(path: &str) -> bool {
    matches!(path.as_bytes(), [drive, b':', b'/' | b'\\', ..] if drive.is_ascii_alphabetic())
}

pub(crate) fn is_relative(path: &str) -> bool {
    !path.starts_with('/') && !has_drive(path)
}

/// A path that counts from a folder of the project, or nothing if it leads out
/// of the project.
pub(crate) fn join(folder: &str, path: &str) -> Option<String> {
    let mut folder = folder;
    let mut path = path;
    loop {
        if let Some(rest) = path.strip_prefix("./") {
            path = rest;
        } else if let Some(rest) = path.strip_prefix("../") {
            if folder.is_empty() {
                return None;
            }
            folder = folder.rsplit_once('/').map_or("", |(above, _)| above);
            path = rest;
        } else if folder.is_empty() {
            return Some(path.to_owned());
        } else {
            return Some(format!("{folder}/{path}"));
        }
    }
}

/// The path in the folder.
pub(crate) fn without<'a>(path: &'a str, folder: &str) -> Option<&'a str> {
    let rest = path.strip_prefix(folder)?;
    if folder.ends_with('/') { Some(rest) } else { rest.strip_prefix('/') }
}

/// The folders that hold all of the paths, the innermost first.
fn common_folders<'a>(paths: &[&'a str]) -> Vec<&'a str> {
    let Some(first) = paths.first() else { return Vec::new() };
    let ends = first.match_indices('/').map(|(at, _)| at.max(1));
    let folders = ends.map(|end| &first[..end]);
    let mut folders: Vec<&str> = folders
        .take_while(|folder| paths.iter().all(|path| without(path, folder).is_some()))
        .collect();
    folders.reverse();
    folders
}

#[cfg(test)]
mod tests {
    use super::*;

    fn index(folder: &str, files: &[&str]) -> Index {
        Index {
            files: files.iter().map(|&file| file.to_owned()).collect(),
            top: None,
            folder: folder.to_owned(),
        }
    }

    fn start(index: &Index, written: &[&str]) -> Start {
        let written: Vec<Cow<str>> = written.iter().map(|path| plain(path)).collect();
        index.start_of(&written.iter().map(|path| &**path).collect::<Vec<_>>())
    }

    fn prefix(prefix: &str, files: u32) -> Prefix {
        Prefix { prefix: prefix.to_owned(), files }
    }

    #[test]
    fn finds_the_folder_of_a_build_server() {
        let index = index("", &["src/a.ts", "src/lib/b.ts", "index.ts"]);
        for (written, folder) in [
            (
                ["/home/runner/work/app/app/src/a.ts", "/home/runner/work/app/app/index.ts"],
                "/home/runner/work/app/app",
            ),
            (
                ["/Users/runner/work/app/src/a.ts", "/Users/runner/work/app/src/lib/b.ts"],
                "/Users/runner/work/app",
            ),
            ([r"D:\a\app\app\src\a.ts", r"D:\a\app\app\src\lib\b.ts"], "D:/a/app/app"),
            ([r"D:\a\app/src/a.ts", r"D:\a\app/src/lib/b.ts"], "D:/a/app"),
            (["/src/a.ts", "/src/lib/b.ts"], "/"),
            (["app/src/a.ts", "app/src/lib/b.ts"], "app"),
            (["../../app/src/a.ts", "../../app/index.ts"], "../../app"),
        ] {
            assert_eq!(start(&index, &written), Start::Clear(prefix(folder, 2)), "{written:?}");
        }
    }

    #[test]
    fn asks_when_two_folders_fit() {
        let index = index("", &["src/a.ts", "packages/x/src/a.ts"]);
        assert_eq!(
            start(&index, &["/ci/packages/x/src/a.ts"]),
            Start::Unclear(vec![prefix("/ci/packages/x", 1), prefix("/ci", 1)])
        );
        assert_eq!(start(&index, &["/ci/src/a.ts"]), Start::Clear(prefix("/ci", 1)));
    }

    #[test]
    fn asks_when_too_few_files_fit() {
        let index = index("", &["a.ts", "b.ts", "c.ts"]);
        let written = ["/ci/a.ts", "/ci/b.ts", "/ci/other/d.ts"];
        assert_eq!(start(&index, &written), Start::Unclear(vec![prefix("/ci", 2)]));
        assert_eq!(start(&index, &["/ci/d.ts"]), Start::Unclear(Vec::new()));
        assert_eq!(start(&index, &["/ci/a.ts", "/tmp/b.ts"]), Start::Unclear(Vec::new()));
        assert_eq!(start(&index, &[]), Start::Unclear(Vec::new()));
    }

    #[test]
    fn one_of_ten_files_may_be_missing() {
        let names: Vec<String> = (0..10).map(|number| format!("{number}.ts")).collect();
        let files: Vec<&str> = names.iter().skip(1).map(String::as_str).collect();
        let written: Vec<String> = names.iter().map(|name| format!("/ci/{name}")).collect();
        let written: Vec<&str> = written.iter().map(String::as_str).collect();
        assert_eq!(start(&index("", &files), &written), Start::Clear(prefix("/ci", 9)));
        assert_eq!(
            start(&index("", &files[1..]), &written),
            Start::Unclear(vec![prefix("/ci", 8)])
        );
    }

    #[test]
    fn knows_a_project_that_is_a_folder_of_its_repository() {
        let index = index("packages/web/", &["src/a.ts", "src/b.ts"]);
        let of_all = ["/ci/app/packages/web/src/a.ts", "/ci/app/packages/api/src/b.ts"];
        assert_eq!(start(&index, &of_all), Start::Clear(prefix("/ci/app", 1)));
        let of_one = ["/ci/app/packages/web/src/a.ts", "/ci/app/packages/web/src/b.ts"];
        assert_eq!(start(&index, &of_one), Start::Clear(prefix("/ci/app/packages/web", 2)));
    }

    #[test]
    fn a_report_of_a_package_counts_from_its_folder() {
        let root = Path::new("/app");
        let files = ["src/a.ts", "src/b.ts", "packages/x/src/a.ts", "packages/y/src/c.ts"];
        let index = index("", &files);
        let folder = |report: &str, written: &[&str]| {
            index.folder_of_report(root, Path::new(report), written)
        };
        let report = "/app/packages/x/coverage/lcov.info";
        assert_eq!(folder(report, &["src/a.ts"]), "packages/x");
        assert_eq!(folder(report, &["./src/a.ts", "../y/src/c.ts"]), "packages/x");
        assert_eq!(folder(report, &["src/a.ts", "src/b.ts"]), "");
        assert_eq!(folder(report, &["packages/x/src/a.ts"]), "");
        assert_eq!(folder(report, &["/app/packages/x/src/a.ts"]), "");
        assert_eq!(folder("/app/coverage/lcov.info", &["src/a.ts"]), "");
        assert_eq!(folder("/tmp/x/lcov.info", &["src/a.ts"]), "");
    }

    #[test]
    fn joins_paths() {
        assert_eq!(join("a/b", "./../c.ts").as_deref(), Some("a/c.ts"));
        assert_eq!(join("a", "../c.ts").as_deref(), Some("c.ts"));
        assert_eq!(join("a", "../../c.ts"), None);
    }

    #[test]
    fn a_folder_is_a_whole_name() {
        assert_eq!(without("/ci/app/a.ts", "/ci/app"), Some("a.ts"));
        assert_eq!(without("/ci/app2/a.ts", "/ci/app"), None);
        assert_eq!(without("/a.ts", "/"), Some("a.ts"));
    }
}
