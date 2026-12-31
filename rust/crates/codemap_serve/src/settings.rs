//! The settings of the project. The file may change while the server runs, and
//! the next question goes by the new ones, as a command would.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use codemap_commits::Location;
use codemap_disk::{Clock, Remembered, noting};
use codemap_project::config::{Overrides, UserConfig, find};
use codemap_project::paths::{FileState, state_of};
use codemap_project::{Config, Refusal, state};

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
    config: Arc<Config>,
    version: Option<Version>,
    /// All that the settings depend on: the file, or the places where one could be,
    /// what it imports, and the folders that `include` names. Nothing if any of it is
    /// so new that it can change once more without a trace. Then it is read again.
    places: Option<Remembered>,
}

/// Which file it is, and in which state.
type Version = (PathBuf, Option<FileState>);

impl Settings {
    pub(crate) fn load(place: Place) -> Result<Self, Refusal> {
        let settings = Self::unread(place)?;
        settings.now()?;
        Ok(settings)
    }

    /// Nobody has read the file yet, so the defaults count until then.
    pub(crate) fn unread(place: Place) -> Result<Self, Refusal> {
        let config = Arc::new(place.config(UserConfig::default())?);
        let loaded = Loaded { is_unread: true, config, version: None, places: None };
        Ok(Self { place, loaded: Mutex::new(loaded) })
    }

    /// Whether the settings come from the file as it is now. Otherwise it is a
    /// program that hasn't run.
    pub(crate) fn are_current(&self) -> bool {
        let loaded = self.loaded();
        self.place.version().is_ok_and(|version| {
            loaded.version == version && (!loaded.is_unread || version.is_none())
        })
    }

    pub(crate) fn are_unread(&self) -> bool {
        self.loaded().is_unread
    }

    fn loaded(&self) -> MutexGuard<'_, Loaded> {
        self.loaded.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// As the file is now. If it is a program and has changed, it runs again.
    pub(crate) fn now(&self) -> Result<Arc<Config>, Refusal> {
        self.follow(|file| {
            UserConfig::read(file, &self.place.root, &mut |line| log(line)).map(Some)
        })
    }

    /// For questions about a change: its config is a program that nobody may
    /// have read yet, so it doesn't run. Then the settings from before count.
    pub(crate) fn without_running(&self) -> Result<Arc<Config>, Refusal> {
        self.follow(|file| UserConfig::read_without_running(file, &mut |line| log(line)))
    }

    /// `read` gives nothing for a program that may not run.
    fn follow(
        &self,
        read: impl FnOnce(&Path) -> Result<Option<UserConfig>, Refusal>,
    ) -> Result<Arc<Config>, Refusal> {
        let mut loaded = self.loaded();
        if loaded.are_same(&self.place) {
            return Ok(Arc::clone(&loaded.config));
        }
        let clock = Clock::read(&state::passing_file(&self.place.state_dir)).ok();
        let (found, notes) = noting(|| -> Result<_, Refusal> {
            let version = self.place.version()?;
            let user = match &version {
                Some((file, _)) => read(file)?,
                None => Some(UserConfig::default()),
            };
            user.map(|user| Ok((version, self.place.config(user)?))).transpose()
        });
        if let Some((version, config)) = found? {
            let places = clock.and_then(|clock| Remembered::of(notes, clock));
            *loaded = Loaded { is_unread: false, config: Arc::new(config), version, places };
        }
        Ok(Arc::clone(&loaded.config))
    }
}

impl Loaded {
    fn are_same(&self, place: &Place) -> bool {
        match &self.places {
            Some(places) => places.is_same(),
            // There, a file counts as new for two minutes, and a program would run for
            // each question until then.
            None => {
                cfg!(windows)
                    && !self.is_unread
                    && place.version().is_ok_and(|version| version == self.version)
            }
        }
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
