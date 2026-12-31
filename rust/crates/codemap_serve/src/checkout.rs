//! One working tree that a server answers for: its settings, its recipes, its
//! index and its watcher.

use std::sync::{Arc, Once, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use codemap_answers::errors;
use codemap_index::{Line, replace_if_damaged};
use codemap_project::Config;
use codemap_recipes::{Catalog, record_run};

use crate::answer::{Answer, Failure};
use crate::index::{Index, PATIENCE};
use crate::life::Life;
use crate::log;
use crate::settings::Settings;
use crate::stop::Stop;
use crate::tools::{self, Tool};
use crate::watch::Follow;
use crate::worktrees::{make_folder, tidy};

const HELPER_ENDS: Duration = Duration::from_millis(200);

#[derive(Debug)]
pub(crate) struct Checkout {
    pub(crate) settings: Settings,
    pub(crate) index: Index,
    pub(crate) schema: OnceLock<String>,
    /// Of the server.
    pub(crate) life: Arc<Life>,
    /// Whether the log names the recipes that can't be used.
    has_named_broken_recipes: Once,
    is_watched: Once,
}

/// One question to a tool or a resource.
#[derive(Debug)]
pub(crate) struct Call {
    pub(crate) stop: Stop,
    /// Until then it waits for the index.
    pub(crate) deadline: Instant,
    /// The settings that count for it
    pub(crate) config: Arc<Config>,
    /// Whether the config of a commit may run, if it is a program
    pub(crate) trusts_base: bool,
    /// Somebody waits for it. The others are the work of a watcher.
    pub(crate) is_question: bool,
}

/// Whether the config may run for a question, if it is a program.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Trust {
    Yes,
    /// Only the one of the commit that a change is compared with. Nobody may have
    /// read that of the change yet. So what its text says counts, or else the
    /// settings from before.
    OnlyBase,
    No,
}

impl Call {
    /// The same call with time for one more thing.
    pub(crate) fn anew(&self) -> Self {
        let deadline = Instant::now() + PATIENCE;
        Self { stop: self.stop.clone(), config: Arc::clone(&self.config), deadline, ..*self }
    }

    /// For work that nobody waits for.
    pub(crate) fn without_end(config: &Config) -> Self {
        const LONG: Duration = Duration::from_hours(24);
        let call = Self::new(Stop::default(), Arc::new(config.clone()), Instant::now() + LONG);
        Self { is_question: false, ..call }
    }

    const fn new(stop: Stop, config: Arc<Config>, deadline: Instant) -> Self {
        Self { stop, deadline, config, trusts_base: false, is_question: true }
    }
}

impl Checkout {
    pub(crate) fn new(settings: Settings, index: Index, life: Arc<Life>) -> Self {
        Self {
            settings,
            index,
            schema: OnceLock::new(),
            life,
            has_named_broken_recipes: Once::new(),
            is_watched: Once::new(),
        }
    }

    /// Follows the files from now on, unless it does already.
    pub(crate) fn watch(self: &Arc<Self>, follow: Follow) {
        self.is_watched.call_once(|| {
            let checkout = Arc::clone(self);
            let label = follow.label.clone();
            let follow = move || {
                checkout.index.watch.follow(&checkout.index, &checkout.settings, &follow);
                if let Some(gone) = follow.ends_without.filter(|project| !project.is_there()) {
                    // Until a run that somebody else waits for has noticed it, too.
                    thread::sleep(HELPER_ENDS);
                    tidy(gone.top(), &checkout.settings.place.state_dir);
                }
            };
            if let Err(error) = thread::Builder::new().spawn(follow) {
                log(format!("{label}: no thread for the file watcher: {error}"));
            }
        });
    }

    /// Ends the watcher and the runs, for good.
    pub(crate) fn end(&self) {
        self.index.watch.end();
        self.index.stop(&self.settings.place.state_dir);
    }

    /// Read again for each question, so that a new recipe is there at once.
    pub(crate) fn catalog(&self) -> Catalog {
        let catalog = Catalog::load(&self.settings.place.state_dir);
        self.has_named_broken_recipes.call_once(|| catalog.notes(None).iter().for_each(log));
        catalog
    }

    /// Notes when a recipe ran last. Nobody misses it if that fails.
    pub(crate) fn remember_run(config: &Config, recipe: &str) {
        if !config.recipe_recency {
            return;
        }
        let recorded = codemap_db::open_existing(&config.database)
            .and_then(|mut db| record_run(&mut db, recipe));
        if let Err(error) = recorded {
            log(format!("[recency] write failed: {}", errors::message(&error)));
        }
    }

    /// Goes by the settings as they are in the file now.
    pub(crate) fn call(&self, stop: Stop, trust: Trust) -> Result<Call, Failure> {
        let config = match trust {
            Trust::Yes => self.settings.now()?,
            // As a server does when it starts there.
            Trust::OnlyBase if self.settings.are_unread() => self.settings.now()?,
            Trust::OnlyBase | Trust::No => self.settings.without_running()?,
        };
        let deadline = stop.since + PATIENCE;
        Ok(Call { trusts_base: trust != Trust::No, ..Call::new(stop, config, deadline) })
    }

    /// Before a question. Somebody may have deleted the state folder.
    pub(crate) fn prepare(&self, call: &Call) -> Result<(), Failure> {
        if !call.config.state_dir.is_dir() {
            make_folder(&self.settings.place.root, &call.config.state_dir)?;
        }
        Ok(())
    }

    /// `args` were checked.
    pub(crate) fn answer(
        &self,
        tool: &Tool,
        args: serde_json::Value,
        call: &Call,
    ) -> Result<Answer, Failure> {
        let answer = tools::answer(self, tool, args, call);
        if codemap_db::has_met_damage() {
            self.replace_damaged_index();
        }
        answer
    }

    /// The answer is lost, but the next one isn't.
    fn replace_damaged_index(&self) {
        let Ok(config) = self.settings.without_running() else { return };
        let mut tell = |line| {
            if let Line::Note(line) = line {
                log(line);
            }
        };
        if let Err(problem) = replace_if_damaged(&config, &mut tell) {
            log(problem.to_string());
        }
    }
}
