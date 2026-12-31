//! The other worktrees of the repository. An agent works in one of them, and its
//! server was started in another. See "Other worktrees" in `README.md`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use codemap_project::git::{self, Identity, Kinship};
use codemap_project::{Refusal, paths, state};
use codemap_recipes::Catalog;
use codemap_text::js;
use serde_json::Value;

use crate::answer::Failure;
use crate::checkout::{Call, Checkout, Trust};
use crate::index::Index;
use crate::life::Life;
use crate::log;
use crate::runs::Runs;
use crate::settings::{Place, Settings};
use crate::stop::Stop;
use crate::tools::{Tool, named_paths};
use crate::watch::Follow;

/// The argument of every tool that names a worktree.
pub(crate) const ROOT: &str = "root";

/// A worktree that nobody asks about for so long has no watcher and takes no memory.
const IDLE: Duration = Duration::from_mins(10);
/// How often somebody looks for those, and for worktrees that are gone.
const LOOK: Duration = Duration::from_secs(2);
/// So many at once. Then the one that was asked about the longest ago goes.
const MOST: usize = 16;

/// Another worktree that a call is about.
#[derive(Debug)]
pub(crate) struct About {
    place: Place,
    /// Its top folder
    top: PathBuf,
    /// Another worktree can take its place meanwhile.
    identity: Identity,
    /// The call names it with `root`. Otherwise only a path leads there.
    pub(crate) is_named: bool,
}

impl About {
    /// Nothing for the server's own folder. Takes `root` out of the arguments.
    pub(crate) fn of_call(
        own: &Place,
        tool: &Tool,
        args: &mut Value,
    ) -> Result<Option<Self>, Failure> {
        let root = args.as_object_mut().and_then(|args| args.shift_remove(ROOT));
        if tool.name() == "move" {
            check_move(own, root.as_ref().and_then(Value::as_str), args)?;
        }
        if let Some(root) = root.as_ref().and_then(Value::as_str) {
            return Self::named(own, root);
        }
        let mut found: Option<(Option<PathBuf>, &str)> = None;
        // A relative path belongs to the server's own folder. In there can be another
        // worktree, and whoever writes has to name it.
        let counts = |path: &&str| tool.writes() || Path::new(path).is_absolute();
        for path in named_paths(args).filter(counts) {
            let top = worktree_of(own, path);
            if top.is_none() && !is_in(own, path) {
                continue;
            }
            match &found {
                Some((before, _)) if *before == top => {}
                Some((_, before)) => {
                    return Err(Failure::new(
                        400,
                        format!(
                            "codemap: \"{before}\" and \"{path}\" are in two worktrees, and an answer is about one. Ask about each in a call of its own."
                        ),
                    ));
                }
                None => found = Some((top, path)),
            }
        }
        let Some((Some(top), path)) = found else { return Ok(None) };
        if tool.writes() {
            let root = js::stringify(&top.to_string_lossy());
            return Err(Failure::new(
                400,
                format!(
                    "codemap: \"{path}\" is in another worktree, and `{}` writes only there if you name it. Add \"{ROOT}\": {root} to the arguments.",
                    tool.name()
                ),
            ));
        }
        Self::at(own, top, false).map(Some)
    }

    /// The same for a single path that leads somewhere.
    pub(crate) fn of_path(own: &Place, path: &str) -> Result<Option<Self>, Failure> {
        worktree_of(own, path).map(|top| Self::at(own, top, false)).transpose()
    }

    fn named(own: &Place, root: &str) -> Result<Option<Self>, Failure> {
        let refuse = |reason: String| Err(Failure::new(400, format!("codemap: {reason}")));
        let folder = Path::new(root);
        if !folder.is_absolute() {
            return refuse(format!("\"{ROOT}\" needs the full path of a folder, not \"{root}\"."));
        }
        if !folder.is_dir() {
            return refuse(format!("there is no folder {root}."));
        }
        let Some(top) = git::other_checkout(&own.root, root) else {
            if is_in(own, root) {
                return Ok(None);
            }
            let own = own.root.display();
            return refuse(format!(
                "{root} belongs to no worktree of {own}, for which this server answers. Run `codemap --root {root} …` in a shell, or start a server there."
            ));
        };
        match git::kinship(&own.root, &top) {
            Kinship::Worktree => Self::at(own, top, true).map(Some),
            Kinship::Moved => refuse(format!(
                "Git looks for the worktree {} in another place. If you have moved it, run `git worktree repair` there.",
                top.display()
            )),
            Kinship::None => refuse(format!(
                "{} isn't a worktree of the repository of {}, for which this server answers. Run `codemap --root {root} …` in a shell, or start a server there.",
                top.display(),
                own.root.display()
            )),
        }
    }

    /// The same project in the worktree with this top folder.
    fn at(own: &Place, top: PathBuf, is_named: bool) -> Result<Self, Failure> {
        let refuse = |reason: String| {
            let top = top.display();
            Err(Failure::new(
                400,
                format!(
                    "codemap: {reason} Run `codemap --root {top} …` in a shell, or start a server there."
                ),
            ))
        };
        let own_top = git::find_top(&own.root).map(|top| paths::canonical(&top));
        let below = own_top.and_then(|top| own.root.strip_prefix(top).ok().map(Path::to_owned));
        let below = below.unwrap_or_default();
        let root = paths::canonical(&top.join(&below));
        if !root.is_dir() || !root.starts_with(&top) {
            return refuse(format!(
                "this server answers for the folder {} of its repository, which the worktree {} doesn't have.",
                below.display(),
                top.display()
            ));
        }
        let Ok(state) = own.state_dir.strip_prefix(&own.root) else {
            return refuse(format!(
                "{} is another worktree, and this server keeps its index outside of the project, in {}. So it answers only for {}.",
                top.display(),
                own.state_dir.display(),
                own.root.display()
            ));
        };
        let config_file = own.config_file.as_ref().map(|file| {
            // One in the project is another file in each worktree.
            file.strip_prefix(&own.root).map_or_else(|_| file.clone(), |file| root.join(file))
        });
        let place = Place { state_dir: root.join(state), root, config_file };
        let identity = Identity::of(&top);
        // In this order, so that both are about the same one.
        let is_worktree = git::kinship(&own.root, &top) == Kinship::Worktree;
        let Some(identity) = identity.filter(|_| is_worktree) else {
            return Err(Self::replaced(&top));
        };
        Ok(Self { place, top, identity, is_named })
    }

    fn replaced(top: &Path) -> Failure {
        let top = top.display();
        Failure::new(409, format!("codemap: the worktree {top} was replaced meanwhile. Ask again."))
    }

    /// To run the config can take seconds, and a run too.
    fn check(&self) -> Result<(), Failure> {
        if self.identity.is_there() { Ok(()) } else { Err(Self::replaced(&self.top)) }
    }

    pub(crate) fn catalog(&self) -> Catalog {
        Catalog::load(&self.place.state_dir)
    }

    /// What the answer says about it.
    pub(crate) fn note(&self, settings: &Settings) -> String {
        let root = self.place.root.display().to_string();
        if self.is_named || settings.are_current() {
            return root;
        }
        format!(
            "{root}\nIts config is a program that didn't run, because the call doesn't name this worktree. Add \"{ROOT}\": {} for its settings.",
            js::stringify(&root)
        )
    }
}

/// The top folder of another worktree that this path is in.
fn worktree_of(own: &Place, path: &str) -> Option<PathBuf> {
    let top = git::other_checkout(&own.root, path)?;
    (git::kinship(&own.root, &top) == Kinship::Worktree).then_some(top)
}

/// Git keeps the files of each worktree for itself.
fn check_move(own: &Place, root: Option<&str>, args: &Value) -> Result<(), Failure> {
    let start = root.map_or(&*own.root, Path::new);
    let (from, to) = (args["from"].as_str(), args["to"].as_str());
    let (Some(from), Some(to)) = (from, to) else { return Ok(()) };
    let worktree = |path: &str| worktree_of(own, &start.join(path).to_string_lossy());
    if worktree(from) == worktree(to) {
        return Ok(());
    }
    Err(Failure::new(
        400,
        format!(
            "codemap move: \"{from}\" and \"{to}\" are in two worktrees, and codemap only moves files within one."
        ),
    ))
}

/// Whether the path is in the project, or beside it in the same worktree.
fn is_in(own: &Place, path: &str) -> bool {
    let path = paths::canonical(&paths::resolve(&own.root, path));
    let top = git::find_top(&own.root).map(|top| paths::canonical(&top));
    path.starts_with(&own.root) || top.is_some_and(|top| path.starts_with(top))
}

/// Those that somebody has asked about.
#[derive(Debug)]
pub(crate) struct Worktrees {
    runs: Arc<Runs>,
    life: Arc<Life>,
    watch: Option<Duration>,
    state: Mutex<State>,
}

#[derive(Debug, Default)]
struct State {
    kept: Vec<Kept>,
    /// A thread looks after them.
    is_looked_after: bool,
    has_ended: bool,
}

#[derive(Debug)]
struct Kept {
    checkout: Arc<Checkout>,
    top: PathBuf,
    identity: Identity,
    calls: usize,
    /// When the last call began or ended.
    last: Instant,
}

/// A call about a worktree, which stays as long as this.
struct Visit<'a> {
    worktrees: &'a Worktrees,
    checkout: Arc<Checkout>,
}

impl Drop for Visit<'_> {
    fn drop(&mut self) {
        let is_it = |kept: &&mut Kept| Arc::ptr_eq(&kept.checkout, &self.checkout);
        let mut state = self.worktrees.state();
        if let Some(kept) = state.kept.iter_mut().find(is_it) {
            kept.calls -= 1;
            kept.last = Instant::now();
        }
        // While all of them had calls, none could go.
        let surplus = state.take_surplus();
        drop(state);
        end_all(&surplus);
    }
}

impl Worktrees {
    pub(crate) fn new(runs: Arc<Runs>, life: Arc<Life>, watch: Option<Duration>) -> Self {
        Self { runs, life, watch, state: Mutex::default() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub(crate) fn visit<T>(
        &'static self,
        about: &About,
        stop: Stop,
        trust: Trust,
        answer: impl FnOnce(&Checkout, &Call) -> Result<T, Failure>,
    ) -> Result<T, Failure> {
        let visit = self.enter(about)?;
        let checkout = &visit.checkout;
        let answered = checkout.call(stop, trust).and_then(|call| {
            about.check()?;
            checkout.prepare(&call)?;
            // Not before its settings are known, or the first run goes by others.
            if let Some(quiet) = self.watch {
                let label = format!("{}: {}", self.life.label, about.place.root.display());
                let ends_without = Some(about.identity.clone());
                checkout.watch(Follow {
                    quiet,
                    label,
                    is_silent: true,
                    ends_without,
                    makes_folder: false,
                });
            }
            let answer = answer(checkout, &call)?;
            about.check()?;
            Ok(answer)
        });
        answered.map_err(|Failure { status, message }| {
            let root = about.place.root.display();
            Failure { status, message: format!("{message}\nWorktree: {root}") }
        })
    }

    fn enter(&'static self, about: &About) -> Result<Visit<'static>, Failure> {
        let mut state = self.state();
        if state.has_ended {
            return Err(Failure::cancelled());
        }
        // Somebody may have deleted it, and made another one there.
        let has_ended = |kept: &mut Kept| {
            let is_same_place = kept.checkout.settings.place.root == about.place.root;
            kept.checkout.index.watch.has_ended()
                || (is_same_place && kept.identity != about.identity)
        };
        let mut unused: Vec<_> = state.kept.extract_if(.., has_ended).collect();
        let is_it = |kept: &&mut Kept| kept.checkout.settings.place.root == about.place.root;
        let known = state.kept.iter_mut().find(is_it).map(|kept| {
            kept.calls += 1;
            Arc::clone(&kept.checkout)
        });
        let checkout = if let Some(checkout) = known {
            checkout
        } else {
            let checkout = self.open(about)?;
            let (calls, last) = (1, Instant::now());
            let (top, kept) = (about.top.clone(), Arc::clone(&checkout));
            let identity = about.identity.clone();
            state.kept.push(Kept { checkout: kept, top, identity, calls, last });
            checkout
        };
        unused.extend(state.take_surplus());
        self.look_after(&mut state);
        drop(state);
        end_all(&unused);
        Ok(Visit { worktrees: self, checkout })
    }

    fn open(&self, About { place, identity, .. }: &About) -> Result<Arc<Checkout>, Refusal> {
        state::check_folder(&place.state_dir)?;
        make_folder(&place.root, &place.state_dir)?;
        let settings = Settings::unread(place.clone())?;
        let index = Index::new(&self.runs, Some(identity.clone()));
        let checkout = Checkout::new(settings, index, Arc::clone(&self.life));
        Ok(Arc::new(checkout))
    }

    /// Starts a thread that lets go of those that nobody needs, as long as there
    /// are any.
    fn look_after(&'static self, state: &mut State) {
        if state.is_looked_after {
            return;
        }
        let look = || {
            loop {
                thread::sleep(LOOK);
                let mut state = self.state();
                let (unused, is_empty) = (state.take_unused(IDLE), state.kept.is_empty());
                state.is_looked_after = !is_empty;
                drop(state);
                end_all(&unused);
                if is_empty {
                    return;
                }
            }
        };
        match thread::Builder::new().spawn(look) {
            Ok(_) => state.is_looked_after = true,
            Err(error) => log(format!("{}: no thread for worktrees: {error}", self.life.label)),
        }
    }

    pub(crate) fn end(&self) {
        let mut state = self.state();
        state.has_ended = true;
        let kept = std::mem::take(&mut state.kept);
        drop(state);
        end_all(&kept);
    }
}

/// Nobody makes a state folder while somebody else deletes one.
static STATE_FOLDERS: Mutex<()> = Mutex::new(());

pub(crate) fn make_folder(root: &Path, state_dir: &Path) -> Result<(), Refusal> {
    let _held = STATE_FOLDERS.lock().unwrap_or_else(PoisonError::into_inner);
    state::prepare_in(root, state_dir)
}

fn end_all(kept: &[Kept]) {
    for Kept { checkout, top, .. } in kept {
        checkout.end();
        if !top.join(".git").exists() {
            tidy(top, &checkout.settings.place.state_dir);
        }
    }
}

/// Git leaves the folder of a deleted worktree if a run has written into it
/// meanwhile. Only what is ours goes, and then the folders that are empty.
///
/// Git may already make another worktree there, beginning with `.git`.
pub(crate) fn tidy(top: &Path, state_dir: &Path) {
    let _held = STATE_FOLDERS.lock().unwrap_or_else(PoisonError::into_inner);
    let git = top.join(".git");
    // Otherwise the folder above isn't ours to delete: Git may just have made it.
    if !state::remove_written(state_dir, &|| !git.exists()) {
        return;
    }
    let above = state_dir.ancestors().skip(1).take_while(|folder| folder.starts_with(top));
    // Up to the first one with something in it.
    above.map(std::fs::remove_dir).take_while(Result::is_ok).for_each(drop);
}

impl State {
    /// Those that nobody has asked about for so long, and those that are gone.
    fn take_unused(&mut self, idle: Duration) -> Vec<Kept> {
        let is_unused = |kept: &mut Kept| {
            let root = &kept.checkout.settings.place.root;
            (kept.calls == 0 && kept.last.elapsed() >= idle)
                || !kept.identity.is_there()
                || !root.is_dir()
        };
        self.kept.extract_if(.., is_unused).collect()
    }

    fn take_surplus(&mut self) -> Vec<Kept> {
        let mut surplus = Vec::new();
        while self.kept.len() > MOST {
            let unused = self.kept.iter().enumerate().filter(|(_, kept)| kept.calls == 0);
            let Some((oldest, _)) = unused.min_by_key(|(_, kept)| kept.last) else { break };
            surplus.push(self.kept.remove(oldest));
        }
        surplus
    }
}

#[cfg(test)]
mod tests {
    use tempfile::{TempDir, tempdir};

    use super::*;

    fn kept(folders: &TempDir, name: usize) -> Kept {
        let root = folders.path().join(name.to_string());
        std::fs::create_dir_all(root.join(".git")).unwrap();
        let state_dir = root.join(".codemap");
        let place = Place { root: root.clone(), state_dir, config_file: None };
        let settings = Settings::unread(place).unwrap();
        let index = Index::new(&Arc::default(), None);
        let checkout = Checkout::new(settings, index, Arc::new(Life::new("test")));
        let identity = Identity::of(&root).unwrap();
        let checkout = Arc::new(checkout);
        Kept { checkout, top: root, identity, calls: 0, last: Instant::now() }
    }

    fn names(state: &State) -> Vec<String> {
        let name = |kept: &Kept| kept.top.file_name().unwrap().to_string_lossy().into_owned();
        state.kept.iter().map(name).collect()
    }

    #[test]
    fn what_nobody_needs_goes() {
        let folders = tempdir().unwrap();
        let mut state = State::default();
        state.kept.extend((0..4).map(|name| kept(&folders, name)));
        assert!(state.take_unused(IDLE).is_empty());
        std::fs::remove_dir_all(folders.path().join("1/.git")).unwrap();
        // Somebody still waits for its answer.
        state.kept[2].calls = 1;
        assert_eq!(state.take_unused(IDLE).len(), 1);
        assert_eq!(names(&state), ["0", "2", "3"]);
        assert_eq!(state.take_unused(Duration::ZERO).len(), 2);
        assert_eq!(names(&state), ["2"]);
    }

    #[test]
    fn the_one_that_was_asked_the_longest_ago_makes_room() {
        let folders = tempdir().unwrap();
        let mut state = State::default();
        state.kept.extend((0..MOST + 2).map(|name| kept(&folders, name)));
        state.kept[0].calls = 1;
        state.kept[1].last = Instant::now();
        assert_eq!(state.take_surplus().len(), 2);
        let names = names(&state);
        assert_eq!(names.len(), MOST);
        assert_eq!(names[..3], ["0", "1", "4"]);
    }

    #[test]
    fn after_a_burst_only_so_many_stay() {
        let folders = tempdir().unwrap();
        let worktrees = Worktrees::new(Arc::default(), Arc::new(Life::new("test")), None);
        let mut visits = Vec::new();
        for name in 0..MOST + 4 {
            let kept = Kept { calls: 1, ..kept(&folders, name) };
            let checkout = Arc::clone(&kept.checkout);
            visits.push(Visit { worktrees: &worktrees, checkout });
            worktrees.state().kept.push(kept);
        }
        drop(visits);
        assert_eq!(worktrees.state().kept.len(), MOST);
    }

    #[test]
    fn what_a_run_left_in_a_deleted_worktree_goes_too() {
        let folders = tempdir().unwrap();
        let leave = |name: usize, files: &[&str]| {
            let kept = kept(&folders, name);
            std::fs::remove_dir(kept.top.join(".git")).unwrap();
            std::fs::create_dir_all(kept.top.join(".codemap/audit-cache/a")).unwrap();
            for file in files {
                std::fs::write(kept.top.join(".codemap").join(file), "").unwrap();
            }
            let top = kept.top.clone();
            end_all(&[kept]);
            top
        };
        assert!(!leave(0, &[".gitignore", "index.db", "index.db.codemap-new-wal"]).exists());
        let written = leave(1, &["index.lock", "config.json"]).join(".codemap");
        let left = std::fs::read_dir(written).unwrap().map(|entry| entry.unwrap().file_name());
        assert_eq!(left.collect::<Vec<_>>(), ["config.json"]);
    }
}
