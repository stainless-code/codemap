use std::path::PathBuf;
use std::sync::{Arc, Once, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use codemap_answers::errors;
use codemap_index::{Line, replace_if_damaged};
use codemap_project::{Config, Refusal};
use codemap_recipes::{Catalog, Recipe, record_run};

use crate::answer::{Answer, Failure};
use crate::index::{Index, PATIENCE};
use crate::life::{self, Life};
use crate::log;
use crate::settings::{Place, Settings};
use crate::stop::Stop;
use crate::tools::{self, Tool};

const PATIENCE_AT_SIGNAL: Duration = Duration::from_secs(10);

/// The project that a server answers for.
#[derive(Debug)]
pub struct Project {
    /// As the person named it
    pub root: PathBuf,
    /// It was found above the folder that the server started in.
    pub is_above_here: bool,
    pub place: Place,
    /// Follows the files, and waits this long until they are quiet.
    pub watch: Option<Duration>,
}

/// It lives as long as the program.
#[derive(Debug)]
pub(crate) struct Server {
    /// As the person named the folder
    pub(crate) root: PathBuf,
    pub(crate) is_above_here: bool,
    pub(crate) settings: Settings,
    pub(crate) index: Index,
    pub(crate) life: Life,
    pub(crate) schema: OnceLock<String>,
    /// Whether the log names the recipes that can't be used.
    has_named_broken_recipes: Once,
}

/// One question to a tool or a resource.
#[derive(Debug)]
pub(crate) struct Call {
    pub(crate) stop: Stop,
    /// Until then it waits for the index.
    pub(crate) deadline: Instant,
    /// The settings that count for it
    pub(crate) config: Arc<Config>,
}

impl Call {
    /// The same call with time for one more thing.
    pub(crate) fn anew(&self) -> Self {
        let Self { stop, config, .. } = self;
        let deadline = Instant::now() + PATIENCE;
        Self { stop: stop.clone(), deadline, config: Arc::clone(config) }
    }

    /// For work that nobody waits for.
    pub(crate) fn without_end(config: &Config) -> Self {
        const LONG: Duration = Duration::from_hours(24);
        let config = Arc::new(config.clone());
        Self { stop: Stop::default(), deadline: Instant::now() + LONG, config }
    }

    fn new(stop: Stop, config: Arc<Config>) -> Self {
        Self { deadline: stop.since + PATIENCE, stop, config }
    }
}

impl Server {
    pub(crate) fn start(
        project: Project,
        label: &'static str,
        after_signal: &'static str,
    ) -> Result<&'static Self, Refusal> {
        let Project { root, is_above_here, place, watch } = project;
        let server = Box::new(Self {
            root,
            is_above_here,
            settings: Settings::load(place)?,
            index: Index::new(),
            life: Life::new(label),
            schema: OnceLock::new(),
            has_named_broken_recipes: Once::new(),
        });
        let server: &'static Self = Box::leak(server);
        life::on_signal(move |signal| {
            server.end(&format!("{signal}{after_signal}"), PATIENCE_AT_SIGNAL);
        });
        if let Some(quiet) = watch {
            let follow = move || {
                server.index.watch.follow(&server.index, &server.settings, quiet, label, false);
            };
            if let Err(error) = thread::Builder::new().spawn(follow) {
                log(format!("{label}: no thread for the file watcher: {error}"));
            }
        }
        Ok(server)
    }

    /// `patience` is for the calls that somebody still waits for.
    pub(crate) fn end(&self, reason: &str, patience: Duration) {
        self.life.end(reason, patience, || self.index.stop(&self.settings.place.state_dir));
    }

    /// The client has closed its input, but may still read.
    pub(crate) fn finish(&self, reason: &str) {
        self.life.finish(reason, PATIENCE, || self.index.stop(&self.settings.place.state_dir));
    }

    /// Read again for each question, so that a new recipe is there at once.
    pub(crate) fn catalog(&self) -> Catalog {
        let catalog = Catalog::load(&self.settings.place.state_dir);
        self.has_named_broken_recipes.call_once(|| catalog.notes(None).iter().for_each(log));
        catalog
    }

    pub(crate) fn params_of(&self, recipe: &str) -> Vec<String> {
        let recipe = self.catalog().find(recipe);
        let params = recipe.iter().flat_map(Recipe::params);
        params.map(|param| param.name.clone()).collect()
    }

    /// Notes when a recipe ran last. Nobody misses it if that fails.
    pub(crate) fn remember_run(config: &Config, recipe: &str) {
        if !config.recipe_recency {
            return;
        }
        let recorded =
            codemap_db::open(&config.database).and_then(|mut db| record_run(&mut db, recipe));
        if let Err(error) = recorded {
            log(format!("[recency] write failed: {}", errors::message(&error)));
        }
    }

    /// Goes by the settings as they are in the file now.
    pub(crate) fn call(&self, stop: Stop) -> Result<Call, Failure> {
        Ok(Call::new(stop, self.settings.now()?))
    }

    /// `args` were checked.
    pub(crate) fn answer(
        &'static self,
        tool: &Tool,
        args: serde_json::Value,
        stop: Stop,
    ) -> Result<Answer, Failure> {
        let call = if tool.is_about_a_change(&args) {
            Call::new(stop, self.settings.without_running()?)
        } else {
            self.call(stop)?
        };
        let answer = tools::answer(self, tool, args, &call);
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
