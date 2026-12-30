//! Which gates count: those of the project, or with `--base` those of the
//! commit where the change starts, so that it can't move its own limits.

use codemap_answers::sql;
use codemap_commits::{
    Base, Location, OldSettings, find_tracked_index, merge_base, unusable_config,
};
use codemap_project::config::{Gate, GateScope, Overrides, UserConfig, find};
use codemap_project::{Config, Refusal};
use codemap_recipes::{Catalog, new_name};
use codemap_search::text::Bounds;
use rustc_hash::FxHashSet;

use super::changes::{Change, GateChanges};
use super::compare::{GateSource, compare_gates};

const UNREAD: &str = "Codemap can't tell whether this change alters a gate: it would have to run the config file for that. The version at the merge base counts until the merge.";

#[derive(Debug)]
pub struct Limits {
    pub gates: Vec<Gate>,
    /// How far a search of the text may go, on a server.
    pub search_bounds: Option<Bounds>,
    pub(super) recipes: Catalog,
    pub(super) base: Option<BaseLimits>,
}

#[derive(Debug)]
pub(super) struct BaseLimits {
    pub(super) commit: String,
    pub(super) user: UserConfig,
    pub(super) changes: GateChanges,
    /// The gates that the change adds or alters. They count after the merge.
    pub(super) new_gates: Vec<Gate>,
    pub(super) new_recipes: Catalog,
}

impl Limits {
    pub fn of_project(config: &Config) -> Self {
        let gates = config.user.gates.clone();
        let recipes = read_recipes(&config.state_dir.join("recipes"), &gates);
        Self { gates, search_bounds: None, recipes, base: None }
    }

    /// `name` is a branch, tag or commit.
    pub fn of_base(
        location: Location,
        name: &str,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Self, Refusal> {
        let commit = merge_base(location.root, name).map_err(|reason| refusal(&reason))?;
        let (user, recipes) = read_base(location, &commit, warn)
            .map_err(|reason| refusal(&unusable_config(&commit, &reason)))?;
        let mut base = BaseLimits {
            commit,
            changes: GateChanges::Unread { unread: UNREAD.to_owned() },
            new_gates: Vec::new(),
            new_recipes: Catalog::default(),
            user,
        };
        let head = match find(location.state_dir, location.config_file)? {
            None => Some(UserConfig::default()),
            Some(file) => UserConfig::read_without_running(&file, warn)?,
        };
        if let Some(head) = head {
            base.new_recipes = read_recipes(&location.state_dir.join("recipes"), &head.gates);
            base.changes = compare_gates(
                GateSource { user: &base.user, recipes: &recipes },
                GateSource { user: &head, recipes: &base.new_recipes },
                location.root,
                location.state_dir,
            )?;
            base.new_gates = head.gates;
            base.new_gates.retain(|gate| base.changes.counts_later(&gate.name));
        }
        Ok(Self { gates: base.user.gates.clone(), search_bounds: None, recipes, base: Some(base) })
    }

    /// The settings with which the project is indexed.
    pub fn config(
        &self,
        location: Location,
        overrides: &Overrides,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Config, Refusal> {
        let Some(BaseLimits { commit, user, .. }) = &self.base else {
            let Location { root, state_dir, config_file } = location;
            return Config::load(root, state_dir, config_file, overrides, warn);
        };
        let user = user.clone().with_auto_index();
        Config::resolve(location.root, location.state_dir, user, overrides, warn)
            .map_err(|reason| refusal(&unusable_config(commit, &reason)))
    }

    /// A server has its settings already. They have to be those of the base.
    pub fn check_loaded(&self, config: &Config, name: &str) -> Result<(), Refusal> {
        let Some(base) = &self.base else { return Ok(()) };
        let changed = config.user.changed_since(&base.user, &config.root, &config.state_dir)?;
        if changed.is_empty() {
            return Ok(());
        }
        Err(refusal(&format!(
            "this index is built with other settings than the merge base has ({}). Run `codemap gate --base {name}` on the command line; it uses the settings of the merge base.",
            changed.join(", ")
        )))
    }

    /// The commit whose index a gate compares with, if there is one.
    pub fn base_index<'a>(&'a self, config: &'a Config) -> Option<Base<'a>> {
        let base = self.base.as_ref()?;
        let compares = self.all().any(|gate| gate.scope == Some(GateScope::Introduced));
        compares.then_some(Base {
            config,
            commit: &base.commit,
            user: &base.user,
            with_all_files: false,
        })
    }

    /// Whether the index needs the history of the files.
    pub fn need_churn(&self) -> bool {
        let read = |gates: &[Gate], recipes: &Catalog| {
            gates.iter().any(|gate| {
                let recipe = gate.recipe.as_ref().and_then(|id| recipes.find(id));
                let sql = recipe.as_ref().map(|recipe| &recipe.sql).or(gate.sql.as_ref());
                sql.is_some_and(|sql| sql::reads_churn(sql))
            })
        };
        read(&self.gates, &self.recipes)
            || self.base.as_ref().is_some_and(|base| read(&base.new_gates, &base.new_recipes))
    }

    /// All that are asked, also those that only count after the merge.
    pub(super) fn all(&self) -> impl Iterator<Item = &Gate> {
        self.gates.iter().chain(self.base.iter().flat_map(|base| &base.new_gates))
    }
}

fn read_base(
    location: Location,
    commit: &str,
    warn: &mut dyn FnMut(&str),
) -> Result<(UserConfig, Catalog), Refusal> {
    let mut old = OldSettings::read(location, commit, warn)?;
    let mut user = old.user.clone();
    if user.gates.iter().all(|gate| gate.recipe.is_none()) {
        return Ok((user, Catalog::default()));
    }
    let folder = old.recipes()?;
    for recipe in user.gates.iter_mut().filter_map(|gate| gate.recipe.as_mut()) {
        if let Some(new) = new_name(recipe)
            && !folder.join(format!("{recipe}.sql")).exists()
        {
            new.clone_into(recipe);
        }
    }
    let mut recipes = read_recipes(&folder, &user.gates);
    recipes.reword_problems(|problem| old.without_copy_path(problem));
    Ok((user, recipes))
}

fn read_recipes(folder: &std::path::Path, gates: &[Gate]) -> Catalog {
    let wanted: FxHashSet<&str> = gates.iter().filter_map(|gate| gate.recipe.as_deref()).collect();
    Catalog::read(folder, |id| wanted.contains(id))
}

impl GateChanges {
    fn counts_later(&self, name: &str) -> bool {
        let Self::Read { gates, .. } = self else { return false };
        gates.iter().any(|gate| gate.name == name && gate.change != Change::Removed)
    }
}

/// Someone who may change the project could commit an index with any answer.
pub(super) fn refuse_committed_index(config: &Config) -> Result<(), Refusal> {
    match find_tracked_index(config).map_err(|reason| refusal(&reason))? {
        None => Ok(()),
        Some(file) => Err(refusal(&format!(
            "Git tracks {file}. Codemap writes this file itself, and a committed one can hold any answer. Delete it with `git rm -f` (a folder needs `-r`), and commit that. Codemap builds it again."
        ))),
    }
}

fn refusal(reason: &impl std::fmt::Display) -> Refusal {
    Refusal(format!("codemap gate: {reason}"))
}
