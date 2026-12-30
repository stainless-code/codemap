//! Which files a run of a recipe needs. See `README.md`.

mod by_file;
mod by_name;
mod graph;
mod index;
mod mentions;
mod name_checks;
mod part;
mod texts;

use codemap_db::rusqlite;
use codemap_project::{Config, Refusal};
use codemap_recipes::{Anchor, Recipe, Resolved, Scope, Values};
use codemap_text::js;
use schemars::JsonSchema;
use serde::Serialize;

pub use index::Unusable;

/// The files that a recipe needs with certain parameters.
#[derive(Debug)]
pub struct Plan<'a> {
    recipe: &'a Recipe,
    values: Values,
    pub anchor: Anchor,
    /// In the order of `sort()` in JavaScript. Or why it takes the whole project.
    pub files: Result<Vec<String>, NeedsAll>,
    pub notes: Vec<Note>,
    /// Why the answer comes from the files on the disk and not from the index.
    pub unusable: Option<Unusable>,
    /// All files of the project, if it had to look for them.
    project: Option<Vec<String>>,
}

/// Why only the whole project is enough.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NeedsAll {
    Always,
    NoValue,
    AllValuesDropped,
    UnresolvedImports,
    WalkWithoutIndex,
    NamePattern,
    NameNotInText,
    NameTooCommon,
    CallsWithoutProvenance,
}

/// A path that somebody gave, and why it doesn't count.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Note {
    pub path: String,
    pub problem: BadPath,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BadPath {
    Outside,
    LinkToOutside,
    Link,
    Missing,
    Folder,
    StartsNoFile,
}

/// Which files a recipe needs.
#[derive(Debug, JsonSchema, Serialize)]
pub struct PlanAnswer<'a> {
    anchor: Anchor,
    mode: PlanMode,
    /// Empty when it needs the whole project.
    files: &'a [String],
}

#[derive(Debug, JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
enum PlanMode {
    /// Only `files`.
    Scoped,
    /// The whole project.
    Full,
}

#[derive(Debug)]
pub enum Problem {
    Refusal(Refusal),
    Index(rusqlite::Error),
    Reading(codemap_index::Problem),
}

impl<'a> Plan<'a> {
    /// Reads the index if it is good enough, and the files on the disk
    /// otherwise. Writes nothing.
    pub fn make(config: &Config, recipe: &'a Recipe, resolved: &Resolved) -> Result<Self, Problem> {
        let mut plan = Self::empty(recipe, resolved);
        plan.choose(config)?;
        Ok(plan)
    }

    fn empty(recipe: &'a Recipe, resolved: &Resolved) -> Self {
        Self {
            recipe,
            values: resolved.by_name(recipe.params()),
            anchor: recipe.anchor(),
            files: Ok(vec![]),
            notes: vec![],
            unusable: None,
            project: None,
        }
    }

    fn choose(&mut self, config: &Config) -> Result<(), Problem> {
        self.files = match self.anchor {
            Anchor::Global => Err(NeedsAll::Always),
            Anchor::File => self.files_of_paths(config)?,
            Anchor::Symbol => self.files_of_names(config)?,
        };
        if let Ok(files) = &mut self.files {
            files.sort_unstable_by(|a, b| js::compare(a, b));
            files.dedup();
        }
        Ok(())
    }

    pub fn answer(&self) -> PlanAnswer<'_> {
        PlanAnswer {
            anchor: self.anchor,
            mode: if self.files.is_ok() { PlanMode::Scoped } else { PlanMode::Full },
            files: self.files.as_deref().unwrap_or_default(),
        }
    }

    fn scope(&self) -> Scope {
        self.recipe.plan.as_ref().map_or(Scope::Neighbours, |plan| plan.scope)
    }

    /// How far a walk goes.
    fn depth(&self) -> u32 {
        let param = self.recipe.plan.as_ref().and_then(|plan| plan.depth_param.as_ref());
        let depth = param.and_then(|name| self.values.get(name)?.as_u64());
        depth.map_or(1, |depth| depth.try_into().unwrap_or(u32::MAX))
    }

    /// Whether each file that it reads has the name in its text. Then no import
    /// has to be followed.
    fn needs_only_mentions(&self) -> bool {
        let is_known = match &*self.recipe.id {
            "find-call-sites" | "find-jsx-usages" | "find-references" => true,
            "find-import-sites" => {
                self.values.get("module").is_none_or(|module| module.as_str() == Some(""))
            }
            _ => false,
        };
        is_known && !self.recipe.is_own
    }
}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        Self::Index(error)
    }
}

impl From<Refusal> for Problem {
    fn from(refusal: Refusal) -> Self {
        Self::Refusal(refusal)
    }
}

impl From<codemap_index::Problem> for Problem {
    fn from(problem: codemap_index::Problem) -> Self {
        Self::Reading(problem)
    }
}
