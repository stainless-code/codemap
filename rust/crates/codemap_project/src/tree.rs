//! What Git knows about a project at one moment.

use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use codemap_disk::both;
use codemap_text::{DENO_CONFIGS, VITE_CONFIGS, is_go_manifest, is_python_manifest, js};
use regex::Regex;
use rustc_hash::FxHashSet;

use crate::config::{Config, Languages};
use crate::files::globs_of;
use crate::{DiskSpelling, git, paths};

const POSITION: &[&str] = &["rev-parse", "--show-prefix", "HEAD"];
const TRACKED: &[&str] = &["ls-files", "--stage", "-v", "-z"];
const STATUS: &[&str] = &["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"];
const WITH_IGNORED: &[&str] = &["--ignored=matching", "--ignore-submodules=all"];

/// Git changes its files while we read, so a look may have to be repeated.
const MAX_LOOKS: u32 = 3;

#[derive(Debug, Default)]
pub struct GitTree {
    /// `""` without a commit.
    pub head: String,
    /// What Git tracks, and new files that it doesn't ignore. Those that are
    /// gone from the disk are missing.
    pub files: FxHashSet<String>,
    /// What differs from the commit, also files that are gone.
    pub dirty: Vec<String>,
    /// Files that Git was told not to look at. Nothing if it didn't say which.
    pub unwatched: Option<FxHashSet<String>>,
    /// Folders in which Git lists nothing: those that it ignores, and other
    /// repositories. Nothing if it didn't say which.
    pub closed: Option<Vec<String>>,
    /// The files on which its settings depend, if somebody has asked.
    pub settings: Option<Vec<PathBuf>>,
    /// Each `package.json`, `tsconfig.json`, `deno.json`, `deno.jsonc` and
    /// `vite.config.*` of the project.
    pub manifests: Option<Vec<String>>,
}

/// What `ls-files` lists.
#[derive(Default)]
struct Tracked {
    files: Vec<String>,
    /// Submodules, each with a `/` at its end.
    closed_folders: Vec<String>,
    unwatched: FxHashSet<String>,
}

impl Tracked {
    /// `H 100644 <hash> <stage>\t<path>`, with another letter for a file that has
    /// a mark.
    fn read(answer: &Answer) -> Option<Self> {
        if answer.is_incomplete {
            return None;
        }
        let mut tracked = Self::default();
        for record in answer.text.split('\0') {
            let Some((facts, path)) = record.split_once('\t') else { continue };
            if facts.get(2..8) == Some("160000") {
                tracked.closed_folders.push(format!("{path}/"));
            } else {
                tracked.files.push(path.to_owned());
            }
            if !facts.starts_with(['H', 'M']) {
                tracked.unwatched.insert(path.to_owned());
            }
        }
        Some(tracked)
    }
}

struct Answer {
    text: String,
    /// Git says so in a warning, and calls it a success.
    is_incomplete: bool,
}

impl GitTree {
    /// Nothing without a repository. `look` runs beside Git, because each takes
    /// about half of the time. It runs again if the repository changed.
    pub fn read_beside<T>(config: &Config, mut look: impl FnMut() -> T) -> (Option<Self>, T) {
        let root = &config.root;
        for _ in 1..MAX_LOOKS {
            let Some(before) = git::state(root) else { break };
            // They are there long before the status, and there is a lot to read.
            let tracked = || ask(root, TRACKED.to_vec()).as_ref().and_then(Tracked::read);
            let (position, (tracked, (status, seen))) = both(
                || ask(root, POSITION.to_vec()),
                || both(tracked, || both(|| ask(root, status_with_ignored()), &mut look)),
            );
            if git::state(root).as_ref() == Some(&before) {
                let tree = position.and_then(|at| Self::from_answers(config, &at, tracked, status));
                return (tree, seen);
            }
        }
        (Self::read_in_order(config), look())
    }

    /// In this order, a file that is added or committed in between is in one of
    /// the two answers at least.
    fn read_in_order(config: &Config) -> Option<Self> {
        let position = ask(&config.root, POSITION.to_vec())?;
        let status = ask(&config.root, status_with_ignored());
        let tracked = ask(&config.root, TRACKED.to_vec()).as_ref().and_then(Tracked::read);
        Self::from_answers(config, &position, tracked, status)
    }

    fn from_answers(
        config: &Config,
        position: &Answer,
        tracked: Option<Tracked>,
        status: Option<Answer>,
    ) -> Option<Self> {
        // The folder may have a line break in its name, the commit hasn't.
        let position = position.text.trim_ascii_end();
        let (prefix, head) = position.rsplit_once('\n').unwrap_or(("", position));
        let (Some(tracked), Some(status)) = (tracked, status) else {
            return Self::read_slowly(config, head, prefix);
        };
        if status.is_incomplete {
            return Self::read_slowly(config, head, prefix);
        }

        let Tracked { mut files, mut closed_folders, unwatched } = tracked;
        let mut dirty = Vec::new();
        let mut ignored = Vec::new();
        let mut gone = FxHashSet::default();
        for (code, path) in status_records(&status.text, prefix) {
            if path.is_empty() || path.ends_with('/') {
                closed_folders.push(path);
            } else if code == "!!" {
                ignored.push(path);
            } else if code != "??" {
                if code.ends_with('D') && !code.starts_with(['D', 'U']) {
                    gone.insert(path.clone());
                }
                dirty.push(path);
            } else if !paths::is_excluded(&path, &config.exclude_dir_names) {
                files.push(path.clone());
                dirty.push(path);
            }
        }
        files.retain(|path| !gone.contains(path));
        let manifests = find_manifests(config, &files, &ignored, &closed_folders);
        Some(Self {
            head: head.to_owned(),
            files: files.into_iter().collect(),
            dirty,
            unwatched: Some(unwatched),
            closed: Some(closed_folders),
            settings: None,
            manifests: Some(manifests),
        })
    }

    /// With an answer less, for example because Git can't read a folder.
    fn read_slowly(config: &Config, head: &str, prefix: &str) -> Option<Self> {
        let files = git::list_files(&config.root, &config.exclude_dir_names).ok()??;
        let status = ask(&config.root, [STATUS, &["--", "."]].concat())?;
        let dirty = status_records(&status.text, prefix).map(|(_, path)| path).collect();
        Some(Self {
            head: head.to_owned(),
            files,
            dirty,
            unwatched: None,
            closed: None,
            settings: None,
            manifests: None,
        })
    }
}

fn status_with_ignored() -> Vec<&'static str> {
    [STATUS, WITH_IGNORED, &["--", "."]].concat()
}

/// Nothing if Git fails.
fn ask(root: &Path, args: Vec<&str>) -> Option<Answer> {
    /// Not for hints, line endings, traces or a missing file monitor.
    static INCOMPLETE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?m)^(?:warning|error): (?:unable to|could not|cannot|failed to)\b.*$")
            .expect("a valid pattern")
    });
    // Without this, reading the status writes to the repository.
    let output = git::command(root).env("GIT_OPTIONAL_LOCKS", "0").args(args).output().ok()?;
    if !output.status.success() {
        return None;
    }
    let reasons = String::from_utf8_lossy(&output.stderr);
    Some(Answer {
        text: String::from_utf8_lossy(&output.stdout).into_owned(),
        is_incomplete: INCOMPLETE
            .find_iter(&reasons)
            .any(|line| !line.as_str().contains("fsmonitor")),
    })
}

/// Each with its two letters. Git writes paths from the top of the repository.
/// One that is shorter than the way to the project is an ignored folder around
/// it, and becomes `""`.
fn status_records<'a>(text: &'a str, prefix: &'a str) -> impl Iterator<Item = (&'a str, String)> {
    text.split('\0').filter(|record| record.len() > 3).map(move |record| {
        let path = record.get(3 + prefix.len()..).unwrap_or_default();
        (&record[..2], path.to_owned())
    })
}

fn find_manifests(
    config: &Config,
    files: &[String],
    ignored: &[String],
    closed_folders: &[String],
) -> Vec<String> {
    let root = &config.root;
    let with_packages = |names: &[String]| {
        let mut names = names.to_vec();
        names.push("node_modules".to_owned());
        names
    };
    let excluded = with_packages(&config.exclude_dir_names);
    let spelling = DiskSpelling::of(root);
    let spell = |path: &str| match &spelling {
        Some(spelling) => spelling.spell(path),
        None => path.to_owned(),
    };
    // `find_manifests` in `codemap_modules` has to find the same.
    let is_in_cache = |path: &str| {
        let folders = path.match_indices('/').map(|(slash, _)| &path[..slash]);
        folders.into_iter().any(|folder| codemap_disk::is_cache(&root.join(folder)))
    };
    let mut link_free = paths::LinkFree::default();
    let mut manifests: Vec<String> = Vec::new();
    let of_git = with_packages(&config.exclude_tracked_dir_names);
    for (paths, excluded, is_ignored) in [(files, &of_git, false), (ignored, &excluded, true)] {
        for path in paths.iter().filter(|path| may_be_manifest(path, config.languages)) {
            let path = spell(path);
            if is_manifest(&path, config.languages)
                && !paths::is_excluded(&path, excluded)
                && link_free.is_file(root, &path)
                && !(is_ignored && is_in_cache(&path))
            {
                manifests.push(path);
            }
        }
    }
    for folder in closed_folders {
        let folder = folder.strip_suffix('/').map_or_default(spell);
        let mut is_folder = || {
            folder.is_empty()
                || link_free.metadata(root, &folder).is_some_and(|found| found.is_dir())
        };
        if paths::is_excluded(&folder, &excluded)
            || !is_folder()
            || is_in_cache(&format!("{folder}/"))
        {
            continue;
        }
        // All that `is_manifest` may take. Everything in a folder that Git ignores can be a lot.
        let names = [
            "**/{package.json,tsconfig.json,deno.json,deno.jsonc,vite.config.*}",
            "**/{pyproject.toml,setup.py,setup.cfg,pytest.ini,tox.ini,manage.py}",
            "**/{settings,wsgi,asgi}.py",
            "**/settings/*.{py,pyi}",
            "**/{Cargo.toml,go.mod,go.work}",
        ];
        let mut found = globs_of(&names, &excluded).find(&root.join(&folder));
        found.retain(|path| is_manifest(path, config.languages));
        found.sort_unstable_by(|a, b| js::compare(a, b));
        let folder = if folder.is_empty() { folder } else { format!("{folder}/") };
        let found = found.iter().map(|path| format!("{folder}{path}"));
        manifests.extend(found.filter(|path| !is_in_cache(path)));
    }
    let mut seen = FxHashSet::default();
    manifests.retain(|path| seen.insert(path.clone()));
    manifests
}

const RUST_MANIFEST: &str = "Cargo.toml";

fn manifests() -> impl Iterator<Item = &'static str> {
    ["package.json", "tsconfig.json"].into_iter().chain(DENO_CONFIGS).chain(VITE_CONFIGS)
}

fn is_manifest(path: &str, languages: Languages) -> bool {
    path.rsplit('/').next().is_some_and(|name| manifests().any(|manifest| manifest == name))
        || is_manifest_of_language(path, languages)
}

fn is_manifest_of_language(path: &str, languages: Languages) -> bool {
    languages.python && is_python_manifest(path)
        || languages.go && is_go_manifest(path)
        || languages.rust && path.rsplit('/').next() == Some(RUST_MANIFEST)
}

/// Git may spell the name differently than the disk.
fn may_be_manifest(path: &str, languages: Languages) -> bool {
    if languages.python && is_python_manifest(&path.to_ascii_lowercase()) {
        return true;
    }
    let path = path.as_bytes();
    let ends_with = |name: &[u8]| {
        path.len() >= name.len() && path[path.len() - name.len()..].eq_ignore_ascii_case(name)
    };
    manifests().any(|name| ends_with(name.as_bytes()))
        || languages.rust && ends_with(RUST_MANIFEST.as_bytes())
        || languages.go && (ends_with(b"go.mod") || ends_with(b"go.work"))
}
