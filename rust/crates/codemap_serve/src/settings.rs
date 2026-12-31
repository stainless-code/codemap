//! The settings of the project. The file may change while the server runs, and
//! the next question goes by the new ones, as a command would.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use codemap_commits::Location;
use codemap_project::config::{Overrides, UserConfig, find};
use codemap_project::paths::{FileState, state_of};
use codemap_project::{Config, Refusal};

use crate::log;

/// Where the settings of a project come from.
#[derive(Clone, Debug)]
pub struct Place {
    pub root: PathBuf,
    pub state_dir: PathBuf,
    /// The option `--config`
    pub config_file: Option<PathBuf>,
}

#[derive(Debug)]
pub(crate) struct Settings {
    pub(crate) place: Place,
    loaded: Mutex<Loaded>,
}

#[derive(Debug)]
struct Loaded {
    /// Nobody has asked yet, so these are the defaults.
    is_unread: bool,
    version: Option<Version>,
    config: Arc<Config>,
}

/// Another one means that the file has changed.
type Version = (PathBuf, Option<FileState>);

impl Settings {
    pub(crate) fn load(place: Place) -> Result<Self, Refusal> {
        let version = place.version()?;
        let config = Arc::new(place.config(place.run(version.as_ref())?)?);
        Ok(Self { place, loaded: Mutex::new(Loaded { is_unread: false, version, config }) })
    }

    /// Nobody has read the file yet, so the defaults count until then.
    pub(crate) fn unread(place: Place) -> Result<Self, Refusal> {
        let config = Arc::new(place.config(UserConfig::default())?);
        Ok(Self { place, loaded: Mutex::new(Loaded { is_unread: true, version: None, config }) })
    }

    /// Whether the settings come from the file as it is now. Otherwise it is a
    /// program that hasn't run.
    pub(crate) fn are_current(&self) -> bool {
        self.place.version().is_ok_and(|version| self.loaded().version == version)
    }

    pub(crate) fn are_unread(&self) -> bool {
        self.loaded().is_unread
    }

    fn loaded(&self) -> MutexGuard<'_, Loaded> {
        self.loaded.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// As the file is now. If it is a program and has changed, it runs again.
    pub(crate) fn now(&self) -> Result<Arc<Config>, Refusal> {
        self.follow(|version| self.place.run(version).map(Some))
    }

    /// For questions about a change: its config is a program that nobody may
    /// have read yet, so it doesn't run. Then the settings from before count.
    pub(crate) fn without_running(&self) -> Result<Arc<Config>, Refusal> {
        self.follow(|version| match version {
            Some((file, ..)) => UserConfig::read_without_running(file, &mut |line| log(line)),
            None => Ok(Some(UserConfig::default())),
        })
    }

    fn follow(
        &self,
        read: impl FnOnce(Option<&Version>) -> Result<Option<UserConfig>, Refusal>,
    ) -> Result<Arc<Config>, Refusal> {
        let version = self.place.version()?;
        let mut loaded = self.loaded();
        if loaded.version != version
            && let Some(user) = read(version.as_ref())?
        {
            let config = Arc::new(self.place.config(user)?);
            *loaded = Loaded { is_unread: false, version, config };
        }
        Ok(Arc::clone(&loaded.config))
    }
}

impl Place {
    /// `may_run` is about the config of a commit.
    pub(crate) fn location(&self, may_run: bool) -> Location<'_> {
        let Self { root, state_dir, config_file } = self;
        Location { root, state_dir, config_file: config_file.as_deref(), may_run }
    }

    fn version(&self) -> Result<Option<Version>, Refusal> {
        let file = find(&self.state_dir, self.config_file.as_deref())?;
        Ok(file.map(|file| {
            let state = state_of(&file);
            (file, state)
        }))
    }

    fn run(&self, version: Option<&Version>) -> Result<UserConfig, Refusal> {
        match version {
            Some((file, ..)) => UserConfig::read(file, &self.root, &mut |line| log(line)),
            None => Ok(UserConfig::default()),
        }
    }

    fn config(&self, user: UserConfig) -> Result<Config, Refusal> {
        let warn = &mut |line: &str| log(line);
        Config::resolve(&self.root, &self.state_dir, user, &Overrides::default(), warn)
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use tempfile::{TempDir, tempdir};

    use super::*;

    fn project(config: &str, text: &str) -> (TempDir, Settings) {
        let folder = tempdir().unwrap();
        let root = folder.path().to_owned();
        fs::write(root.join(config), text).unwrap();
        let state_dir = root.join(".codemap");
        let place = Place { config_file: Some(root.join(config)), root, state_dir };
        (folder, Settings::load(place).unwrap())
    }

    #[test]
    fn follows_the_file() {
        let (folder, settings) = project("a.json", r#"{ "include": ["a"] }"#);
        assert_eq!(settings.now().unwrap().include, ["a"]);
        let file = folder.path().join("a.json");
        fs::write(&file, r#"{ "include": ["a", "b"] }"#).unwrap();
        assert_eq!(settings.without_running().unwrap().include, ["a", "b"]);
        fs::write(&file, "{").unwrap();
        settings.now().unwrap_err();
        fs::write(&file, r#"{ "include": ["c"] }"#).unwrap();
        assert_eq!(settings.now().unwrap().include, ["c"]);
        fs::remove_file(file).unwrap();
        assert_ne!(settings.now().unwrap().include, ["c"]);
    }

    #[cfg(unix)]
    #[test]
    fn another_file_with_the_same_size_and_time_counts_too() {
        let (folder, settings) = project("a.json", r#"{ "include": ["a"] }"#);
        let [file, next] = ["a.json", "next"].map(|name| folder.path().join(name));
        fs::write(&next, r#"{ "include": ["b"] }"#).unwrap();
        let time = fs::metadata(&file).unwrap().modified().unwrap();
        fs::File::options().write(true).open(&next).unwrap().set_modified(time).unwrap();
        fs::rename(next, file).unwrap();
        assert_eq!(settings.now().unwrap().include, ["b"]);
    }

    #[test]
    fn the_program_of_a_change_does_not_run() {
        let (folder, settings) = project("a.mjs", r#"export default { include: ["a"] };"#);
        let trace = folder.path().join("trace");
        let program = format!(
            "import {{ writeFileSync }} from 'node:fs';\nwriteFileSync({trace:?}, '');\nexport default {{ include: ['b'] }};"
        );
        fs::write(folder.path().join("a.mjs"), program).unwrap();
        assert_eq!(settings.without_running().unwrap().include, ["a"]);
        assert!(!trace.exists());
    }
}
