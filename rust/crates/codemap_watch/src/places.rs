use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use codemap_project::state::{CONFIGS, WrittenFiles};
use codemap_project::{Config, git, paths};
use rustc_hash::FxHashSet;

/// The files of Git that change with the branch, a commit or the list of files.
const OF_GIT: [&str; 3] = ["HEAD", "index", "logs/HEAD"];

/// Where changes can matter.
#[derive(Debug)]
pub(crate) struct Places {
    pub(crate) root: PathBuf,
    /// Of this working tree. For a second one it isn't below the root.
    git_dir: Option<PathBuf>,
    /// The folders between the project and the top of its repository. Their
    /// `.gitignore`, `tsconfig.json` and `package.json` count too.
    above: Vec<PathBuf>,
    /// Only the config in it matters. Every question reads the recipes anew.
    state_dir: PathBuf,
    own: WrittenFiles,
    /// The names of folders of which nothing counts, not even what Git tracks.
    excluded: Vec<String>,
    ignored: Mutex<Ignored>,
}

/// What Git ignored when somebody asked. Nothing if that may be different now.
#[derive(Debug, Default)]
struct Ignored {
    paths: FxHashSet<PathBuf>,
    /// How often it was forgotten.
    age: u64,
}

impl Places {
    pub(crate) fn of(config: &Config) -> Self {
        let root = config.root.clone();
        let above = git::find_top(&root).map_or_default(|top| {
            root.ancestors()
                .skip(1)
                .take_while(|folder| folder.starts_with(&top))
                .map(Path::to_owned)
                .collect()
        });
        Self {
            git_dir: git::folder_of_repository(&root).map(|folder| paths::canonical(&folder)),
            above,
            state_dir: config.state_dir.clone(),
            own: WrittenFiles::of(&root, &config.state_dir),
            excluded: config.exclude_tracked_dir_names.clone(),
            ignored: Mutex::default(),
            root,
        }
    }

    /// The folders beside the project, of which only the files directly inside
    /// matter.
    pub(crate) fn beside(&self) -> impl Iterator<Item = PathBuf> {
        let git = self.git_dir.iter().flat_map(|folder| [folder.clone(), folder.join("logs")]);
        self.above.iter().cloned().chain(git).chain([self.state_dir.clone()])
    }

    /// Whether a change of this file or folder means nothing for the index. Not
    /// everything else means something: only Git knows what it ignores.
    pub(crate) fn is_noise(&self, path: &Path) -> bool {
        if let Some(name) = self.git_dir.as_ref().and_then(|git| path.strip_prefix(git).ok()) {
            return !OF_GIT.iter().any(|file| name == Path::new(file));
        }
        if let Ok(name) = path.strip_prefix(&self.state_dir) {
            return !CONFIGS.iter().any(|config| name == Path::new(config));
        }
        let Ok(inside) = path.strip_prefix(&self.root) else {
            let is_above = |folder| self.above.iter().any(|above| above == folder);
            return !path.parent().is_some_and(is_above) || path.is_dir();
        };
        let inside = paths::with_slashes(&inside.to_string_lossy());
        paths::is_excluded(&inside, &self.excluded) || self.own.has(&inside)
    }

    /// Whether a change of this file or folder can matter, as far as anybody
    /// knows yet.
    pub(crate) fn matters(&self, path: &Path) -> bool {
        if self.is_noise(path) {
            return false;
        }
        let is_of_git = self.git_dir.as_ref().is_some_and(|git| path.starts_with(git));
        let mut ignored = self.ignored();
        if is_of_git || path.file_name().is_some_and(|name| name == ".gitignore") {
            let age = ignored.age + 1;
            *ignored = Ignored { age, ..Ignored::default() };
            return true;
        }
        ignored.paths.is_empty() || !path.ancestors().any(|part| ignored.paths.contains(part))
    }

    fn ignored(&self) -> MutexGuard<'_, Ignored> {
        self.ignored.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn learn_what_is_ignored(&self) {
        let age = self.ignored().age;
        let paths = self.ask_what_is_ignored(&[]);
        let mut ignored = self.ignored();
        if ignored.age == age {
            ignored.paths = paths;
        }
    }

    /// Files, and folders in which nothing is tracked. For a folder, nothing
    /// says what is inside. Only `inside` these paths, if there are any.
    pub(crate) fn ask_what_is_ignored(&self, inside: &[PathBuf]) -> FxHashSet<PathBuf> {
        if self.git_dir.is_none() {
            return FxHashSet::default();
        }
        let mut git = git::command(&self.root);
        git.args(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
        let Ok(listed) = git.arg("--").args(inside).output() else { return FxHashSet::default() };
        let paths = listed.stdout.split(|byte| *byte == 0).filter(|path| !path.is_empty());
        // Joined, a path is the same with and without a slash at its end.
        paths.map(|path| self.root.join(String::from_utf8_lossy(path).as_ref())).collect()
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use codemap_project::config::Overrides;

    use super::*;

    #[test]
    fn knows_what_is_only_noise() {
        let folder = tempfile::tempdir().unwrap();
        let top = paths::canonical(folder.path());
        fs::create_dir_all(top.join(".git/logs")).unwrap();
        let root = top.join("app");
        fs::create_dir(&root).unwrap();
        let state = root.join(".codemap");
        let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| {}).unwrap();
        let places = Places::of(&config);
        for (path, is_noise) in [
            ("app", false),
            ("app/src/a.ts", false),
            ("app/.gitignore", false),
            ("app/dist/a.js", false),
            ("app/node_modules/a/index.js", true),
            ("app/.codemap/index.db-wal", true),
            ("app/.codemap/config.json", false),
            ("app/.codemap/recipes/mine.sql", true),
            ("app/packages/x/.codemap/index.db", true),
            (".git", true),
            (".git/objects/ab/cd", true),
            (".git/index.lock", true),
            (".git/index", false),
            (".git/HEAD", false),
            (".git/logs/HEAD", false),
            (".gitignore", false),
            ("other/a.ts", true),
        ] {
            assert_eq!(places.is_noise(&top.join(path)), is_noise, "{path}");
        }
        assert!(places.is_noise(Path::new("/elsewhere/a.ts")));
        let beside: Vec<PathBuf> = places.beside().collect();
        assert_eq!(beside, [top.clone(), top.join(".git"), top.join(".git/logs"), state]);
    }
}
