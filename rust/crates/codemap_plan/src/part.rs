//! The files for a first answer, when there is no complete index yet.

use codemap_index::Part;
use codemap_project::{Config, find_files};
use codemap_recipes::{Anchor, FILE_PARAMS, Recipe, Resolved, SYMBOL_PARAMS};
use codemap_text::js;
use serde_json::Value;

use crate::{Plan, Problem, Unusable};

impl Plan<'_> {
    /// Nothing if the recipe takes the whole project, or if a part of it could
    /// give a wrong answer.
    pub fn part_for(
        config: &Config,
        recipe: &Recipe,
        resolved: &Resolved,
    ) -> Result<Option<Part>, Problem> {
        let mut plan = Plan::empty(recipe, resolved);
        // A plan reads much of the project, so it isn't made for nothing.
        if !(plan.anchor == Anchor::File || plan.needs_only_mentions()) {
            return Ok(None);
        }
        plan.choose(config)?;
        if plan.unusable == Some(Unusable::Unreadable) {
            return Ok(None);
        }
        let anchors = plan.asked_for();
        let Ok(files) = plan.files else { return Ok(None) };
        let project =
            plan.project.map_or_else(|| Ok(find_files(config)?.paths), Ok::<_, Problem>)?;
        // It says how many files of other languages it leaves out, and a part of the project
        // doesn't have all of them.
        if project.iter().any(|path| config.languages.have(&config.root, path)) {
            return Ok(None);
        }
        Ok(Some(Part { files, anchors, project: project.into_iter().collect() }))
    }

    /// As [`Self::part_for`], for an index that stays. One that holds nothing would
    /// say nothing about later questions.
    pub fn part_to_keep(
        config: &Config,
        recipe: &Recipe,
        resolved: &Resolved,
    ) -> Result<Option<Part>, Problem> {
        let part = Plan::part_for(config, recipe, resolved)?;
        let is_about_files = recipe.anchor() == Anchor::File;
        Ok(part.filter(|part| !(part.files.is_empty() && is_about_files)))
    }

    /// The names and paths in the parameters, each once.
    fn asked_for(&self) -> Vec<String> {
        let prefixes = self.recipe.plan.as_ref().map_or(&[][..], |plan| &plan.prefix_params);
        let mut asked: Vec<String> = Vec::new();
        for param in self.recipe.params() {
            let name = &*param.name;
            let is_anchor = FILE_PARAMS.contains(&name)
                || SYMBOL_PARAMS.contains(&name)
                || prefixes.contains(&param.name);
            let Some(Value::String(text)) = self.values.get(name).filter(|_| is_anchor) else {
                continue;
            };
            for value in text.split(['\u{1e}', '\r', '\n']).map(js::trim) {
                if !(value.is_empty() || asked.iter().any(|known| known == value)) {
                    asked.push(value.to_owned());
                }
            }
        }
        asked
    }
}
