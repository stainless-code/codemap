//! The config of a commit, and the recipes beside it. A config that has to be
//! run is run in a copy of the commit, so that it imports the files of that
//! commit. It can still write wherever its user can: the README says which
//! configs are run, and why.

use std::fs;
use std::path::{Path, PathBuf};

use codemap_project::config::{self, Source, UserConfig};
use codemap_project::{Refusal, paths, state};
use tempfile::TempDir;

use crate::commit::{Commit, CommitFile, Written};
use crate::git::{Given, cannot_start, missing_files_message, run, top_of};
use crate::{links, name_paths};

/// Where a project keeps its settings.
#[derive(Clone, Copy, Debug)]
pub struct Location<'a> {
    pub root: &'a Path,
    pub state_dir: &'a Path,
    /// The option `--config`.
    pub config_file: Option<&'a Path>,
    /// Whether the config of a commit may run, if it is a program.
    pub may_run: bool,
}

/// The settings of a project as they were in a commit.
#[derive(Debug)]
pub struct OldSettings {
    pub user: UserConfig,
    top: PathBuf,
    commit: String,
    /// Below the top of the repository.
    state_dir: String,
    copy: Option<Copy>,
}

/// Files of the commit in a folder that is deleted at the end.
#[derive(Debug)]
struct Copy {
    scratch: TempDir,
    unwritten: Vec<String>,
    /// Those that lead out of it, or to nothing.
    dead_links: Vec<String>,
}

const NOT_RUN: &str =
    "It is a program, and it doesn't run for a call that doesn't name this worktree with `root`.";

const OWN_PACKAGE: &str = "@stainless-code/codemap";

impl OldSettings {
    pub fn read(
        location: Location,
        commit: &str,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Self, Refusal> {
        let top = paths::canonical(&top_of(location.root));
        let state_dir = path_in(&top, location.state_dir, STATE_DIR)?;
        let file = location.config_file.map(|file| path_in(&top, file, CONFIG_FILE)).transpose()?;
        let mut settings = Self {
            user: UserConfig::default(),
            top,
            commit: commit.to_owned(),
            state_dir,
            copy: None,
        };
        if let Some(user) = settings.read_text(file.as_deref(), warn)? {
            settings.user = user;
            return Ok(settings);
        }
        settings.copy = Some(Copy::make(&settings.top, commit, "")?);
        let copy = settings.copy.as_ref().expect("made right above");
        let root = copy.top().join(crate::project_folder(location.root));
        let user = settings.read_from(copy, &root, file.as_deref(), location.may_run, warn);
        settings.user = user.map_err(|error| copy.explain(error))?;
        Ok(settings)
    }

    /// Nothing if the file would have to be run, or if there is a link: it can
    /// lead to other files of the commit.
    fn read_text(
        &self,
        config_file: Option<&str>,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Option<UserConfig>, Refusal> {
        let ask = |args: &[&str]| {
            let answer = run(&self.top, args, Given::default()).map_err(|e| cannot_start(&e))?;
            if answer.is_success {
                return Ok(answer);
            }
            let short = self.commit.get(..10).unwrap_or(&self.commit);
            Err(Refusal(
                missing_files_message(short, &answer.stderr)
                    .unwrap_or_else(|| format!("git {} failed: {}", args[0], answer.stderr)),
            ))
        };
        let folder = if self.state_dir.is_empty() { "." } else { &self.state_dir };
        let mut args = vec!["ls-tree", "-r", "-z", &self.commit, "--", folder];
        args.extend(config_file);
        let entries = ask(&args)?.entries();
        if entries.iter().any(|entry| entry.starts_with("120000 ")) {
            return Ok(None);
        }
        let candidates = match config_file {
            Some(file) => vec![file.to_owned()],
            None => state::CONFIGS.iter().map(|name| below(&self.state_dir, name)).collect(),
        };
        let is_there = |path: &String| {
            entries
                .iter()
                .any(|entry| entry.split_once('\t').is_some_and(|(_, known)| known == path))
        };
        let Some(file) = candidates.into_iter().find(is_there) else {
            return Ok(Some(UserConfig::default()));
        };
        let text = ask(&["cat-file", "blob", &format!("{}:{file}", self.commit)])?.text();
        let source = Source { file: Path::new(&file), commit: Some(&self.commit) };
        UserConfig::from_text(source, &text, warn)
    }

    fn read_from(
        &self,
        copy: &Copy,
        root: &Path,
        config_file: Option<&str>,
        may_run: bool,
        warn: &mut dyn FnMut(&str),
    ) -> Result<UserConfig, Refusal> {
        let top = copy.top();
        let state_dir = top.join(&self.state_dir);
        let config_file = config_file.map(|file| top.join(file));
        for path in [Some(&state_dir), config_file.as_ref()].into_iter().flatten() {
            copy.refuse_dead_links(&top, path)?;
        }
        let Some(file) = config::find(&state_dir, config_file.as_deref())? else {
            return Ok(UserConfig::default());
        };
        let source = Source { file: &file, commit: Some(&self.commit) };
        let text = fs::read(&file).map_err(|error| Refusal(error.to_string()))?;
        if let Some(user) = UserConfig::from_text(source, &String::from_utf8_lossy(&text), warn)? {
            return Ok(user);
        }
        if !may_run {
            return Err(Refusal(NOT_RUN.to_owned()));
        }
        offer_own_package(copy.scratch.path())
            .map_err(|error| Refusal(format!("The config can't be run: {error}")))?;
        UserConfig::run(source, root, warn).map_err(|Refusal(reason)| {
            Refusal(format!(
                "{reason}\nIt runs on a copy of that commit. There it can import files of the repository, the modules built into Node, and {OWN_PACKAGE}, but no installed package."
            ))
        })
    }

    /// The folder with the recipes of the project in this commit. It may not
    /// exist.
    pub fn recipes(&mut self) -> Result<PathBuf, Refusal> {
        if self.copy.is_none() {
            self.copy = Some(Copy::make(&self.top, &self.commit, &self.state_dir)?);
        }
        let copy = self.copy.as_ref().expect("made right above");
        Ok(copy.top().join(&self.state_dir).join("recipes"))
    }

    /// Paths of the copy say nothing to the person who reads a message.
    pub fn without_copy_path(&self, text: &str) -> String {
        self.copy.as_ref().map_or_else(|| text.to_owned(), |copy| copy.without_path(text))
    }
}

/// Why the config of a commit is of no use.
pub fn unusable_config(commit: &str, reason: &Refusal) -> String {
    let short = commit.get(..10).unwrap_or(commit);
    format!("the config at the merge base {short} can't be used. {reason}")
}

impl Copy {
    /// Of the files below `folder`.
    fn make(top: &Path, commit: &str, folder: &str) -> Result<Self, Refusal> {
        let cannot_make = |error| Refusal(format!("codemap: can't make a folder: {error}"));
        let scratch =
            tempfile::Builder::new().prefix("codemap-base-").tempdir().map_err(cannot_make)?;
        let mut copy = Self { scratch, unwritten: Vec::new(), dead_links: Vec::new() };
        fs::create_dir(copy.top()).map_err(cannot_make)?;
        let commit = Commit::read(top, commit)?;
        let files: Vec<&CommitFile> =
            commit.below(folder).into_iter().map(|(_, file)| file).collect();
        let Written { forbidden, mut links } = commit.write(&files, &copy.top())?;
        links::make(&mut links, &copy.top()).map_err(cannot_make)?;
        copy.unwritten = forbidden.iter().map(|file| file.path.clone()).collect();
        let dead = links.into_iter().filter(|link| !link.is_made);
        copy.dead_links = dead.map(|link| link.path).collect();
        Ok(copy)
    }

    fn top(&self) -> PathBuf {
        paths::canonical(self.scratch.path()).join("base")
    }

    /// On the way to `path`, or below it.
    fn refuse_dead_links(&self, top: &Path, path: &Path) -> Result<(), Refusal> {
        let place = paths::below(top, &paths::canonical(path)).unwrap_or_default();
        let is_on_the_way =
            |link: &&String| paths::is_below(&place, link) || paths::is_below(link, &place);
        let Some(link) = self.dead_links.iter().find(is_on_the_way) else { return Ok(()) };
        Err(Refusal(format!(
            "{} is a link that leads out of the repository, or to a file that isn't in this commit.",
            top.join(link).display()
        )))
    }

    fn without_path(&self, text: &str) -> String {
        let top = self.top().join("");
        text.replace(&*top.to_string_lossy(), "")
    }

    fn explain(&self, Refusal(reason): Refusal) -> Refusal {
        let mut reason = self.without_path(&reason);
        if !self.unwritten.is_empty() {
            reason.extend([
                "\nThe system doesn't allow writing ",
                &name_paths(&self.unwritten),
                " into that copy.",
            ]);
        }
        Refusal(reason)
    }
}

fn below(folder: &str, name: &str) -> String {
    if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") }
}

type Setting = (&'static str, &'static str);
const STATE_DIR: Setting = ("state directory", "`--state-dir` or CODEMAP_STATE_DIR");
const CONFIG_FILE: Setting = ("config file", "`--config`");

/// A link at the end stays a link, because Git has it as one.
fn path_in(top: &Path, path: &Path, (what, option): Setting) -> Result<String, Refusal> {
    let folder = paths::canonical(path.parent().unwrap_or(path));
    let with_link = path.file_name().map_or_else(|| folder.clone(), |name| folder.join(name));
    paths::below(top, &with_link).ok_or_else(|| {
        Refusal(format!(
            "The {what} must be inside the repository, because Codemap reads its version at the merge base from Git, but {} is outside of it. Name one inside with {option}, or leave that setting out.",
            path.display()
        ))
    })
}

/// All that a config imports from codemap itself.
fn offer_own_package(folder: &Path) -> std::io::Result<()> {
    let package = folder.join("node_modules").join(OWN_PACKAGE);
    fs::create_dir_all(&package)?;
    fs::write(package.join("package.json"), r#"{ "type": "module", "exports": "./index.js" }"#)?;
    fs::write(package.join("index.js"), "export const defineConfig = (config) => config;\n")
}
