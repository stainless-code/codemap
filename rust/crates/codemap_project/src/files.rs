use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;

use codemap_glob::Globs;
use codemap_text::js;
use rustc_hash::FxHashSet;

use crate::config::{Config, FileSettings, UserConfig, is_default_include};
use crate::{DiskSpelling, Refusal, bundled, fold, git, paths, scripts};

#[derive(Debug)]
pub struct Files {
    /// Below the root, with `/`, in the order of `sort()` in JavaScript.
    pub paths: Vec<String>,
    /// How many were left out because a tool wrote them.
    pub bundled: usize,
    /// What Git tracks, and new files that it doesn't ignore. Empty without a
    /// repository.
    pub known_to_git: FxHashSet<String>,
}

/// The files that the config asks for and that Git doesn't ignore.
pub fn find_files(config: &Config) -> Result<Files, Refusal> {
    let excluded = &config.exclude_dir_names;
    let (found, listed) = thread::scope(|scope| {
        let listed = scope.spawn(|| git::list_files(&config.root, excluded));
        let found = find_on_disk(config, excluded);
        (found, listed.join().expect("listing the files doesn't panic"))
    });
    let listed = listed?;
    let mut paths = match &listed {
        None => found,
        Some(listed) => {
            let mut paths = tracked_exceptions(config, listed);
            paths.extend(keep_listed(&config.root, found, listed));
            paths
        }
    };
    paths.sort_unstable_by(|a, b| js::compare(a, b));
    paths.dedup();
    let found = paths.len();
    if config.skip_bundled_files {
        paths = without_bundled(&config.root, paths);
    }
    Ok(Files { bundled: found - paths.len(), paths, known_to_git: listed.unwrap_or_default() })
}

/// The files of a commit that was written into a folder of its own, where Git
/// knows nothing. All its files are tracked ones.
pub fn find_files_of_commit(config: &Config) -> Files {
    let mut paths = find_on_disk(config, &config.exclude_tracked_dir_names);
    paths.sort_unstable_by(|a, b| js::compare(a, b));
    paths.dedup();
    let found = paths.len();
    if config.skip_bundled_files {
        paths = without_bundled(&config.root, paths);
    }
    Files { bundled: found - paths.len(), paths, known_to_git: FxHashSet::default() }
}

/// Which of these files an index reads, by their names alone. `true` in the
/// place of each that it may read.
pub fn pick_files(user: &UserConfig, files: &[&str]) -> Vec<bool> {
    let FileSettings { include, exclude_dir_names, skip_bundled_files, previews } = user
        .file_settings(|folder| {
            let folder = paths::in_folder(folder);
            files.iter().any(|path| path.starts_with(&folder))
        });
    let globs = globs(&include, "", &exclude_dir_names);
    let finds_scripts = finds_scripts(previews.python, &include);
    let takes = |path: &str| {
        let may_be_script = finds_scripts && scripts::has_no_ending(path);
        (may_be_script || globs.takes(path))
            && !paths::is_excluded(path, &exclude_dir_names)
            && !(skip_bundled_files && bundled::has_bundled_name(path))
    };
    files
        .iter()
        .map(|path| {
            takes(path) || in_other_spelling(path, globs.start()).is_some_and(|path| takes(&path))
        })
        .collect()
}

/// The path as the search gives it, if it starts in `folder` on a disk that
/// ignores case and `folder` has another name there.
fn in_other_spelling(path: &str, folder: &str) -> Option<String> {
    let depth = folder.split('/').count();
    let (end, _) = path.match_indices('/').nth(depth - 1)?;
    let (start, rest) = path.split_at(end);
    (start != folder && fold(start) == fold(folder)).then(|| format!("{folder}{rest}"))
}

pub fn no_match_message(patterns: &[String]) -> String {
    let start = if patterns.is_empty() {
        r#"The "include" setting is empty"#.to_owned()
    } else {
        format!(r#"The "include" patterns ({}) match no files"#, patterns.join(", "))
    };
    format!(
        "{start}, so the index is empty and this answer says nothing about the code. Fix the patterns in the Codemap config."
    )
}

/// For patterns that don't come from the config.
pub(crate) fn globs_of(patterns: &[&str], excluded: &[String]) -> Globs {
    let patterns: Vec<String> = patterns.iter().map(|&pattern| pattern.to_owned()).collect();
    Globs::new(&patterns, &below(excluded))
}

fn below(folders: &[String]) -> Vec<String> {
    folders.iter().map(|name| format!("**/{name}/**")).collect()
}

/// Which single files count, without a walk through the project.
#[derive(Debug)]
pub struct Included<'a> {
    config: &'a Config,
    wanted: Wanted<'a>,
    link_free: paths::LinkFree,
}

impl<'a> Included<'a> {
    pub fn new(config: &'a Config) -> Self {
        let wanted = Wanted::new(config, &config.exclude_tracked_dir_names);
        Self { config, wanted, link_free: paths::LinkFree::default() }
    }

    /// Whether the settings ask for a file with this name. Folders such as
    /// `build` don't count here, because Git may track files in them.
    pub fn takes(&self, path: &str) -> bool {
        self.wanted.takes(path)
    }

    /// Whether this Python file of the index was a script without an ending, and
    /// is none any more.
    pub fn is_former_script(&self, path: &str) -> bool {
        self.wanted.with_scripts.is_some() && scripts::has_no_ending(path) && !self.takes(path)
    }

    /// Whether it can be read: it is a file, no link leads to it, and no tool
    /// wrote it.
    pub fn is_readable(&mut self, path: &str) -> bool {
        self.link_free.is_file(&self.config.root, path) && !self.is_bundled(path)
    }

    /// Whether anything is there, and no link leads to it.
    pub fn is_there(&mut self, path: &str) -> bool {
        self.link_free.metadata(&self.config.root, path).is_some()
    }

    pub fn is_bundled(&self, path: &str) -> bool {
        self.config.skip_bundled_files && bundled::is_bundled(&self.config.root, path)
    }
}

/// For names that may be spelled in another way. It rather takes too many.
#[derive(Debug)]
pub struct IncludedInAnyCase {
    globs: Option<Globs>,
    finds_scripts: bool,
}

impl IncludedInAnyCase {
    pub fn new(config: &Config) -> Self {
        // A letter in brackets already stands for something else.
        let is_plain = |pattern: &String| !pattern.contains(['[', '\\', '!']);
        let patterns: Vec<String> =
            config.include.iter().filter(|pattern| !pattern.starts_with('!')).cloned().collect();
        let globs = patterns.iter().all(is_plain).then(|| {
            let patterns: Vec<String> = patterns.iter().map(|one| in_any_case(one)).collect();
            Globs::new(&patterns, &[])
        });
        Self { globs, finds_scripts: finds_scripts(config.previews.python, &config.include) }
    }

    pub fn takes(&self, path: &str) -> bool {
        self.finds_scripts && scripts::has_no_ending(path)
            || self.globs.as_ref().is_none_or(|globs| globs.takes(path))
    }
}

/// A list of one's own names all files.
fn finds_scripts(python: bool, include: &[String]) -> bool {
    python && is_default_include(include)
}

/// The files that `include` asks for.
#[derive(Debug)]
struct Wanted<'a> {
    root: &'a Path,
    globs: Globs,
    /// The same with all names that a script can have. Only for Python.
    with_scripts: Option<Globs>,
}

impl<'a> Wanted<'a> {
    fn new(config: &'a Config, excluded: &[String]) -> Self {
        let root = config.root.to_string_lossy();
        let with_scripts = finds_scripts(config.previews.python, &config.include).then(|| {
            let mut include = config.include.clone();
            include.push(scripts::PATTERN.to_owned());
            globs(&include, &root, excluded)
        });
        let globs = globs(&config.include, &root, excluded);
        Self { root: &config.root, globs, with_scripts }
    }

    fn takes(&self, path: &str) -> bool {
        self.globs.takes(path)
            || self.with_scripts.as_ref().is_some_and(|globs| {
                scripts::has_no_ending(path) && globs.takes(path) && self.is_script(path)
            })
    }

    fn is_script(&self, path: &str) -> bool {
        scripts::runs_python(&self.root.join(path))
    }

    fn find(&self) -> Vec<String> {
        let Some(globs) = &self.with_scripts else { return self.globs.find(self.root) };
        let mut paths = globs.find(self.root);
        paths.retain(|path| {
            !scripts::has_no_ending(path) || self.globs.takes(path) || self.is_script(path)
        });
        paths
    }
}

/// `root` is where full paths in the patterns count from.
fn globs(include: &[String], root: &str, excluded: &[String]) -> Globs {
    let below = below(excluded);
    let root = format!("{}/", paths::with_slashes(root));
    let is_default = is_default_include(include);
    let patterns: Vec<String> = include
        .iter()
        .map(|pattern| match pattern {
            pattern if is_default => in_any_case(pattern),
            pattern => below_root(pattern, &root),
        })
        .collect();
    Globs::new(&patterns, &below)
}

/// A pattern may be a full path.
fn below_root(pattern: &str, root: &str) -> String {
    let (sign, path) = match pattern.strip_prefix('!') {
        Some(path) => ("!", path),
        None => ("", pattern),
    };
    format!("{sign}{}", path.strip_prefix(root).unwrap_or(path))
}

/// `ts` becomes `[tT][sS]`. Names of folders such as `Build` still count as
/// they are written.
fn in_any_case(pattern: &str) -> String {
    let mut result = String::new();
    for c in pattern.chars() {
        if c.is_ascii_alphabetic() {
            result.extend(['[', c.to_ascii_lowercase(), c.to_ascii_uppercase(), ']']);
        } else {
            result.push(c);
        }
    }
    result
}

fn find_on_disk(config: &Config, excluded: &[String]) -> Vec<String> {
    let mut paths = Wanted::new(config, excluded).find();
    if is_shared_folder_linked(&config.root, &paths) {
        return Vec::new();
    }
    paths.retain(|path| !paths::is_excluded(path, excluded));
    paths
}

/// Links are never followed, but the search starts in the folder that all
/// patterns share, and that can be one.
fn is_shared_folder_linked(root: &Path, paths: &[String]) -> bool {
    let Some(first) = paths.first() else { return false };
    first
        .match_indices('/')
        .map(|(slash, _)| &first[..=slash])
        .take_while(|folder| paths.iter().all(|path| path.starts_with(folder)))
        .any(|folder| {
            codemap_disk::symlink_metadata(&root.join(&folder[..folder.len() - 1]))
                .is_ok_and(|found| found.is_symlink())
        })
}

fn keep_listed(root: &Path, found: Vec<String>, listed: &FxHashSet<String>) -> Vec<String> {
    let (mut kept, others): (Vec<_>, Vec<_>) =
        found.into_iter().partition(|path| listed.contains(path));
    if !others.is_empty() && DiskSpelling::of(root).is_some() {
        let folded: FxHashSet<String> = listed.iter().map(|path| fold(path)).collect();
        kept.extend(others.into_iter().filter(|path| folded.contains(&fold(path))));
    }
    kept
}

/// Files that Git tracks although a folder such as `build` is left out.
fn tracked_exceptions(config: &Config, listed: &FxHashSet<String>) -> Vec<String> {
    let always_excluded = &config.exclude_tracked_dir_names;
    let mut paths: Vec<String> = listed
        .iter()
        .filter(|path| {
            paths::is_excluded(&path.to_lowercase(), &config.exclude_dir_names)
                && !paths::is_excluded(path, always_excluded)
        })
        .cloned()
        .collect();
    if paths.is_empty() {
        return paths;
    }
    if let Some(spelling) = DiskSpelling::of(&config.root) {
        for path in &mut paths {
            *path = spelling.spell(path);
        }
    }
    let wanted = Wanted::new(config, always_excluded);
    let mut link_free = paths::LinkFree::default();
    paths.retain(|path| wanted.takes(path) && link_free.is_file(&config.root, path));
    paths
}

/// Looks into many files, so more than one thread does it.
fn without_bundled(root: &Path, paths: Vec<String>) -> Vec<String> {
    let next = AtomicUsize::new(0);
    let bundled = Mutex::new(FxHashSet::default());
    let look = || {
        while let Some(path) = paths.get(next.fetch_add(1, Ordering::Relaxed)) {
            if bundled::is_bundled(root, path) {
                bundled.lock().expect("nothing panics with the lock").insert(path.clone());
            }
        }
    };
    let threads = thread::available_parallelism().map_or(1, usize::from).min(8);
    thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(look);
        }
    });
    let bundled = bundled.into_inner().expect("nothing panics with the lock");
    paths.into_iter().filter(|path| !bundled.contains(path)).collect()
}
