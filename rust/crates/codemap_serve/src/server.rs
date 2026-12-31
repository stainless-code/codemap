use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use codemap_project::git::Identity;
use codemap_project::{Refusal, program};
use codemap_recipes::{Catalog, Recipe};
use serde_json::Value;

use crate::answer::{Answer, Failure};
use crate::checkout::{Checkout, Trust};
use crate::index::{Index, PATIENCE};
use crate::life::{self, Life};
use crate::resources::{self, Resource};
use crate::runs::Runs;
use crate::settings::{Place, Settings};
use crate::stop::Stop;
use crate::tools::{Issues, Tool, check};
use crate::watch::Follow;
use crate::worktrees::{About, Worktrees};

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
    /// The one that it was started for
    pub(crate) own: Arc<Checkout>,
    /// The other worktrees of the same repository
    others: Worktrees,
    pub(crate) life: Arc<Life>,
}

impl Server {
    pub(crate) fn start(
        project: Project,
        label: &'static str,
        after_signal: &'static str,
    ) -> Result<&'static Self, Refusal> {
        let Project { root, is_above_here, place, watch } = project;
        program::leave_this_folder();
        let (life, runs) = (Arc::new(Life::new(label)), Arc::new(Runs::default()));
        let project = Identity::of_second_worktree(&place.root);
        let index = Index::new(&runs, project.clone());
        let own = Arc::new(Checkout::new(Settings::load(place)?, index, Arc::clone(&life)));
        let others = Worktrees::new(runs, Arc::clone(&life), watch);
        let server: &'static Self =
            Box::leak(Box::new(Self { root, is_above_here, own, others, life }));
        life::on_signal(move |signal| {
            server.end(&format!("{signal}{after_signal}"), PATIENCE_AT_SIGNAL);
        });
        if let Some(quiet) = watch {
            let label = label.to_owned();
            server.own.watch(Follow {
                quiet,
                label,
                is_silent: false,
                ends_without: project,
                makes_folder: false,
            });
        }
        Ok(server)
    }

    /// `patience` is for the calls that somebody still waits for.
    pub(crate) fn end(&self, reason: &str, patience: Duration) {
        self.life.end(reason, patience, || self.stop());
    }

    /// The client has closed its input, but may still read.
    pub(crate) fn finish(&self, reason: &str) {
        self.life.finish(reason, PATIENCE, || self.stop());
    }

    fn stop(&self) {
        self.own.end();
        self.others.end();
    }

    /// The arguments as the tool reads them.
    pub(crate) fn check(&self, tool: &Tool, args: Value) -> Result<Value, Issues> {
        let about = args.get("recipe").is_some().then(|| args.clone());
        // Only to say what is wrong. Another worktree has its own recipes.
        let params_of = |recipe: &str| {
            let about = about.clone().map(|mut args| {
                About::of_call(&self.own.settings.place, tool, &mut args).ok().flatten()
            });
            about.flatten().map_or_else(
                || params_of(&self.own.catalog(), recipe),
                |other| params_of(&other.catalog(), recipe),
            )
        };
        check(tool.name(), tool.schema(), args, &params_of)
    }

    /// `args` were checked.
    pub(crate) fn answer(
        &'static self,
        tool: &Tool,
        mut args: Value,
        stop: Stop,
    ) -> Result<Answer, Failure> {
        let about = About::of_call(&self.own.settings.place, tool, &mut args)?;
        let trust = if tool.is_about_a_change(&args) { Trust::OnlyBase } else { Trust::Yes };
        let Some(other) = about else {
            let call = self.own.call(stop, trust)?;
            self.own.prepare(&call)?;
            return self.own.answer(tool, args, &call);
        };
        let trust = if other.is_named { trust } else { Trust::No };
        self.others.visit(&other, stop, trust, |checkout, call| {
            let mut answer = checkout.answer(tool, args, call)?;
            answer.notes.worktree = Some(other.note(&checkout.settings));
            Ok(answer)
        })
    }

    /// Nothing if there is no such resource.
    pub(crate) fn read(&'static self, uri: &str, stop: Stop) -> Result<Option<Resource>, Failure> {
        let path = resources::full_path(uri);
        let about = path.map(|path| About::of_path(&self.own.settings.place, &path)).transpose()?;
        let Some(other) = about.flatten() else {
            let call = self.own.call(stop, Trust::Yes)?;
            self.own.prepare(&call)?;
            return resources::read(&self.own, uri, &call);
        };
        self.others.visit(&other, stop, Trust::No, |checkout, call| {
            let read = resources::read(checkout, uri, call)?;
            Ok(read.map(|resource| resource.about(&other.note(&checkout.settings))))
        })
    }
}

fn params_of(catalog: &Catalog, recipe: &str) -> Vec<String> {
    let recipe = catalog.find(recipe);
    let params = recipe.iter().flat_map(Recipe::params);
    params.map(|param| param.name.clone()).collect()
}
