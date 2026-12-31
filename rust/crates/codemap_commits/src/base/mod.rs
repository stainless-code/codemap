//! The index of another commit. Its files are written into a folder of the
//! state directory and indexed there, once for each commit.
//!
//! ```text
//! <state>/audit-cache/<entry>/files/…        what the commit has, and nothing else
//!                            /index.db       and all else that codemap writes
//! ```
//!
//! A commit can have a link at any place in `files`, so codemap writes nothing
//! there after the links are made.

mod cache;
mod files;
mod installed;

use std::fs;
use std::path::{Path, PathBuf};

use codemap_db::is_damage;
use codemap_db::rusqlite::Connection;
use codemap_index::{
    CommitToIndex, Start, create_base_folder, index_commit, remove_base, settings_of,
};
use codemap_modules::Moved;
use codemap_project::config::{Overrides, UserConfig};
use codemap_project::{Config, Refusal, git, paths, state};
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};

use crate::commit::{Commit, CommitFile, FileKind, FolderMaker, Written, write_empty_files};
use crate::git::{project_folder, top_of};
use crate::links;
use crate::names::{count, name_paths};
use cache::Unfinished;
pub use cache::tidy_cache;
use files::BaseFiles;

/// Which commit is meant, and how it is indexed.
#[derive(Clone, Copy, Debug)]
pub struct Base<'a> {
    /// The project as it is now.
    pub config: &'a Config,
    pub commit: &'a str,
    /// The settings for the index of the commit.
    pub user: &'a UserConfig,
    /// For a search of the text, all files need their contents.
    pub with_all_files: bool,
}

#[derive(Debug)]
pub struct BaseIndex {
    pub db: Connection,
    /// Its settings, for the folder of the commit.
    pub config: Config,
    /// Files that the system didn't allow to write, so nobody can say anything
    /// about them.
    pub unwritten: Vec<String>,
}

/// What the folder of a commit says about itself.
#[derive(Deserialize, Serialize)]
struct Record {
    places: Vec<String>,
    installed: String,
    unwritten: Vec<String>,
}

const FILES: &str = "files";
const RECORD: &str = "base.json";
/// Is there if all files have their contents.
const WHOLE: &str = "whole-commit";

struct Found {
    entry: PathBuf,
    unwritten: Vec<String>,
}

impl Base<'_> {
    /// Whether `open` finds an index, and need not make it.
    pub fn is_there(&self) -> bool {
        self.find(&self.entry()).is_some()
    }

    pub fn open(&self) -> Result<BaseIndex, Refusal> {
        let entry = self.entry();
        let found = match self.find(&entry) {
            Some(found) => found,
            None => self.build(&entry, None)?,
        };
        self.read(found)
    }

    /// Makes the index if it isn't there. `open` brings that of the project up to
    /// date, if it is no start for this one as it is. The inner result is about
    /// this one.
    pub fn make<T>(
        &self,
        open: impl FnMut() -> Result<T, Refusal>,
    ) -> Result<Result<(), Refusal>, Refusal> {
        self.find_or_make(open).map(|made| made.map(drop))
    }

    fn find_or_make<T>(
        &self,
        mut open: impl FnMut() -> Result<T, Refusal>,
    ) -> Result<Result<Found, Refusal>, Refusal> {
        let entry = self.entry();
        if let Some(found) = self.find(&entry) {
            return Ok(Ok(found));
        }
        let mut problem = None;
        let mut open = || {
            let opened = open();
            let is_open = opened.is_ok();
            problem = opened.err();
            is_open
        };
        let made = self.build(&entry, Some(&mut open));
        problem.map_or(Ok(made), Err)
    }

    /// The index of the project, and this one. `open` opens the first one and
    /// brings it up to date. It comes last, because files may change while a new
    /// base is made.
    pub fn open_with<T>(
        &self,
        mut open: impl FnMut() -> Result<T, Refusal>,
    ) -> Result<(T, Result<BaseIndex, Refusal>), Refusal> {
        let base = self.find_or_make(&mut open)?.and_then(|found| self.read(found));
        Ok((open()?, base))
    }

    fn entry(&self) -> PathBuf {
        cache::entry(&self.config.state_dir, self.commit, &self.identity())
    }

    fn read(&self, found: Found) -> Result<BaseIndex, Refusal> {
        let database = found.entry.join(state::DATABASE);
        let db = codemap_db::open_read_only(&database).map_err(|error| {
            Refusal(format!("the index of the base commit can't be opened ({error})."))
        })?;
        let config = self.config_in(&found.entry)?;
        Ok(BaseIndex { db, config, unwritten: found.unwritten })
    }

    fn identity(&self) -> String {
        let folder = project_folder(&self.config.root);
        format!("{folder}\0{}", settings_of(self.config, self.commit))
    }

    fn find(&self, entry: &Path) -> Option<Found> {
        let top = git::find_top(&self.config.root)?;
        let is_behind_link = entry.parent().is_some_and(state::is_link);
        if is_behind_link || !is_readable(&entry.join(state::DATABASE)) {
            return None;
        }
        let record = fs::read_to_string(entry.join(RECORD)).ok()?;
        let Record { places, installed, unwritten } = serde_json::from_str(&record).ok()?;
        if installed != installed::stamp(&places, &installed::Installed::read(&top, &places)) {
            return None;
        }
        // Writing them may be allowed by now.
        let paths: Vec<&str> = unwritten.iter().map(String::as_str).collect();
        let is_same = write_empty_files(&self.root_in(entry), &paths)
            .is_ok_and(|left| left.len() == unwritten.len());
        is_same.then(|| Found { entry: entry.to_owned(), unwritten })
    }

    /// `open` says whether the index of the project is up to date now.
    fn build(
        &self,
        entry: &Path,
        open: Option<&mut dyn FnMut() -> bool>,
    ) -> Result<Found, Refusal> {
        let state_dir = &self.config.state_dir;
        create_base_folder(state_dir).map_err(|error| state::cannot_write(state_dir, &error))?;
        let mut unfinished = Unfinished::new(state_dir, self.commit);
        let cannot_write = |error: std::io::Error| state::cannot_write(state_dir, &error);
        fs::create_dir(&unfinished.path).map_err(cannot_write)?;
        let top = top_of(&self.config.root);
        let commit = Commit::read(&top, self.commit)?;
        let mut start = self.start(&unfinished.path, &commit);
        if start.is_none()
            && let Some(open) = open
        {
            if !open() {
                return Err(Refusal("the index of the project can't be opened.".to_owned()));
            }
            start = self.start(&unfinished.path, &commit);
        }
        let folder = unfinished.path.join(FILES);
        let record = loop {
            let (record, moved) = self.write_files(&folder, &top, &commit, start.as_ref())?;
            if self
                .index(&unfinished.path, &top, &moved, start.take())
                .map_err(|reason| Refusal(format!("indexing the base commit failed ({reason}).")))?
            {
                break record;
            }
            // It takes all files.
            remove_base(&folder);
        };
        if self.with_all_files && record.unwritten.is_empty() {
            fs::write(unfinished.path.join(WHOLE), "").map_err(cannot_write)?;
        }
        let text = serde_json::to_string(&record).expect("plain values");
        fs::write(unfinished.path.join(RECORD), text).map_err(cannot_write)?;

        if !unfinished.keep_as(entry) {
            // Another run was faster, or an older entry is out of date.
            if let Some(found) = self.find(entry) {
                return Ok(found);
            }
            remove_base(entry);
            if !unfinished.keep_as(entry) {
                return Err(Refusal(format!(
                    "cache rename failed for sha {} and no existing entry found.",
                    self.commit
                )));
            }
        }
        tidy_cache(state_dir, Some(entry));
        Ok(Found { entry: entry.to_owned(), unwritten: record.unwritten })
    }

    /// The files alone have all that it takes, whatever is wrong with the index
    /// of the project.
    fn start(&self, entry: &Path, commit: &Commit) -> Option<Start> {
        let project = project_folder(&self.config.root);
        let files = commit.below(&project).into_iter();
        let files = files.map(|(path, file)| (path.to_owned(), file.kind == FileKind::File));
        let database = entry.join(state::DATABASE);
        Start::copied(self.config, &database, self.commit, files).ok().flatten()
    }

    fn write_files(
        &self,
        folder: &Path,
        top: &Path,
        commit: &Commit,
        start: Option<&Start>,
    ) -> Result<(Record, Vec<Moved>), Refusal> {
        let cannot_write =
            |error: std::io::Error| state::cannot_write(&self.config.state_dir, &error);
        fs::create_dir(folder).map_err(cannot_write)?;
        let project = &project_folder(&self.config.root);
        let mut files = BaseFiles::new(commit, project, folder, self.user, start);
        files.write_known(self.with_all_files)?;
        let root = folder.join(project);
        if root.exists() && !root.is_dir() {
            // The project was a file then.
            fs::remove_file(&root).map_err(cannot_write)?;
        }
        fs::create_dir_all(&root).map_err(cannot_write)?;

        let places = installed::places(commit, project);
        let installed = installed::Installed::read(top, &places);
        installed::link(top, folder, commit, &installed)?;
        let moved = installed::moved(top, folder, &places);
        files.write_named_by_others(&moved)?;
        let record = Record {
            installed: installed::stamp(&places, &installed),
            places,
            unwritten: files.forbidden_paths(),
        };
        Ok((record, moved))
    }

    fn index(
        &self,
        entry: &Path,
        top: &Path,
        moved: &[Moved],
        start: Option<Start>,
    ) -> Result<bool, Refusal> {
        let config = self.config_in(entry)?;
        let tops = [top, &paths::canonical(&entry.join(FILES))];
        let target = CommitToIndex { config: &config, commit: self.commit, moved, tops };
        index_commit(target, start).map_err(|problem| Refusal(problem.to_string()))
    }

    /// The folder of the project among the files of the commit.
    fn root_in(&self, entry: &Path) -> PathBuf {
        entry.join(FILES).join(project_folder(&self.config.root))
    }

    fn config_in(&self, entry: &Path) -> Result<Config, Refusal> {
        let root = paths::canonical(&self.root_in(entry));
        let state_dir = paths::canonical(entry);
        let user = self.user.clone();
        let config = Config::resolve(&root, &state_dir, user, &Overrides::default(), &mut |_| {})?;
        let database = state_dir.join(state::DATABASE);
        Ok(Config { database, clones: self.config.clones.clone(), ..config })
    }
}

/// Nobody saves anything in this index, so a damaged one counts as none. Whoever
/// reads one that is locked gets the reason.
fn is_readable(database: &Path) -> bool {
    let look = || codemap_db::open_read_only(database)?.table_exists(None, "files");
    database.exists() && look().unwrap_or_else(|error| !is_damage(&error))
}

impl BaseIndex {
    /// Which files are missing, for the person who asked.
    pub fn warning(&self) -> Option<String> {
        let them = match self.unwritten.len() {
            0 => return None,
            1 => "it",
            _ => "them",
        };
        Some(format!(
            "Warning: the system doesn't allow writing {} of the base commit, so the comparison leaves {them} out: {}. A sandbox can forbid that.",
            count(self.unwritten.len(), "file"),
            name_paths(&self.unwritten)
        ))
    }

    /// Gives all files of the project their contents, for a search of the text.
    /// Gives back their paths.
    pub fn write_all_files(
        &mut self,
        config: &Config,
        commit: &str,
    ) -> Result<Vec<String>, Refusal> {
        let commit = Commit::read(&top_of(&config.root), commit)?;
        let own = commit.below(&project_folder(&config.root));
        let paths = own.iter().map(|(path, _)| (*path).to_owned()).collect();
        let marker = self.config.state_dir.join(WHOLE);
        if marker.exists() {
            return Ok(paths);
        }
        self.unwritten = self.write_missing(config, &commit, own)?;
        if self.unwritten.is_empty() {
            fs::write(marker, "")
                .map_err(|error| state::cannot_write(&config.state_dir, &error))?;
        }
        Ok(paths)
    }

    /// Gives these files their contents, if the commit has them. An index that
    /// began with the one of the project left out those that were the same then.
    pub fn write_files<'a>(
        &self,
        config: &Config,
        commit: &str,
        paths: impl Iterator<Item = &'a str>,
    ) -> Result<(), Refusal> {
        let missing: FxHashSet<&str> = paths.filter(|path| self.lacks(path)).collect();
        if missing.is_empty() {
            return Ok(());
        }
        let commit = Commit::read(&top_of(&config.root), commit)?;
        let mut own = commit.below(&project_folder(&config.root));
        own.retain(|(path, _)| missing.contains(path));
        self.write_missing(config, &commit, own).map(drop)
    }

    fn lacks(&self, path: &str) -> bool {
        fs::symlink_metadata(self.config.root.join(path))
            .map_or(true, |found| found.is_file() && found.len() == 0)
    }

    /// Gives back those that the system doesn't allow to write.
    fn write_missing(
        &self,
        config: &Config,
        commit: &Commit,
        mut files: Vec<(&str, &CommitFile)>,
    ) -> Result<Vec<String>, Refusal> {
        let cannot_write = |error: std::io::Error| state::cannot_write(&config.state_dir, &error);
        files.retain(|(path, _)| self.lacks(path));
        let scratch = Unfinished::new(&config.state_dir, &commit.sha);
        fs::create_dir(&scratch.path).map_err(cannot_write)?;
        let whole: Vec<&CommitFile> = files.iter().map(|(_, file)| *file).collect();
        let Written { forbidden, mut links } = commit.write(&whole, &scratch.path)?;
        let mut folders = FolderMaker::default();
        for (path, file) in &files {
            let source = scratch.path.join(&file.path);
            if fs::symlink_metadata(&source).is_ok()
                && folders.make_for(&self.config.root, path).map_err(cannot_write)?
            {
                fs::rename(source, self.config.root.join(path)).map_err(cannot_write)?;
            }
        }
        links::make(&mut links, &self.config.state_dir.join(FILES)).map_err(cannot_write)?;
        files.retain(|(_, file)| forbidden.contains(file));
        Ok(files.into_iter().map(|(path, _)| path.to_owned()).collect())
    }
}
