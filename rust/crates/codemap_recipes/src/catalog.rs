use std::path::Path;

use codemap_text::{did_you_mean, locale_compare};
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::Value;

use crate::frontmatter::text_of;
use crate::recency::Recency;
use crate::recipe::{ActionSchema, Param, ParamKind, Recipe};

/// The id, the SQL and the text of each recipe that codemap brings.
const BUNDLED: &[(&str, &str, &str)] = include!(concat!(env!("OUT_DIR"), "/bundled.rs"));

const RENAMED: [(&str, &str); 8] = [
    ("churn-complexity-hotspots", "churn-complexity"),
    ("clone-hotspots", "files-by-duplicated-tokens"),
    ("find-leftover-console", "find-console-calls"),
    ("high-cognitive-complexity", "functions-by-cognitive-complexity"),
    ("high-crap-score", "symbols-by-crap-score"),
    ("stale-imports", "unused-imports"),
    ("untested-and-dead", "exported-functions-without-callers"),
    ("worst-covered-exports", "exports-by-coverage"),
];

/// The name now of a recipe that codemap brought under another one.
pub fn new_name(id: &str) -> Option<&'static str> {
    RENAMED.iter().find(|(old, _)| *old == id).map(|(_, new)| *new)
}

/// The recipes of codemap and of a project. One of the project takes the place
/// of one of codemap with the same id.
#[derive(Clone, Debug, Default)]
pub struct Catalog {
    own: Vec<Recipe>,
    /// Recipes of the project that can't be used: the id, and why.
    broken: Vec<(String, String)>,
}

impl Catalog {
    /// `state_dir` is the folder that has the `recipes` of the project.
    pub fn load(state_dir: &Path) -> Self {
        Self::read(&state_dir.join("recipes"), |_| true)
    }

    /// Reads only those recipes of the project that somebody wants. `folder` has
    /// them, and can be of another commit.
    pub fn read(folder: &Path, is_wanted: impl Fn(&str) -> bool) -> Self {
        let mut catalog = Self::default();
        for id in ids_in(folder).into_iter().filter(|id| is_wanted(id)) {
            match Recipe::read(folder, &id) {
                Ok(recipe) => {
                    let shadows = bundled(&id).is_some();
                    catalog.own.push(Recipe { shadows, ..recipe });
                }
                Err(problem) => catalog.broken.push((id, problem)),
            }
        }
        catalog
    }

    pub fn find(&self, id: &str) -> Option<Recipe> {
        if self.broken.iter().any(|(broken, _)| broken == id) {
            return None;
        }
        self.own.iter().find(|recipe| recipe.id == id).cloned().or_else(|| bundled(id))
    }

    pub fn ids(&self) -> Vec<&str> {
        let own: FxHashSet<&str> = self.own.iter().map(|recipe| &*recipe.id).collect();
        let is_free =
            |id: &&str| !own.contains(id) && !self.broken.iter().any(|(broken, _)| broken == id);
        let mut ids: Vec<&str> = BUNDLED.iter().map(|(id, ..)| *id).filter(is_free).collect();
        ids.extend(self.own.iter().map(|recipe| &*recipe.id));
        ids.sort_by(|a, b| locale_compare(a, b));
        ids
    }

    pub fn all(&self) -> Vec<Recipe> {
        self.ids().into_iter().filter_map(|id| self.find(id)).collect()
    }

    /// What happened to a recipe that somebody knows: it can't be used, or it
    /// has another name now.
    pub fn problem(&self, id: &str) -> Option<String> {
        if let Some(problem) = self.problem_of(id) {
            return Some(problem.to_owned());
        }
        let (old, new) = RENAMED.iter().find(|(old, _)| *old == id)?;
        Some(format!("\"{old}\" is now called \"{new}\"."))
    }

    /// Why a recipe of the project can't be used.
    pub fn problem_of(&self, id: &str) -> Option<&str> {
        self.broken.iter().find(|(broken, _)| broken == id).map(|(_, problem)| &**problem)
    }

    /// Lets a caller name the places in the problems another way.
    pub fn reword_problems(&mut self, reword: impl Fn(&str) -> String) {
        for (_, problem) in &mut self.broken {
            *problem = reword(problem);
        }
    }

    /// Why there is no recipe with this id. `command` is who says it.
    pub fn unknown(&self, id: &str, command: &str) -> String {
        if let Some(problem) = self.problem(id) {
            return format!("{command}: {problem}");
        }
        let near = did_you_mean(id, &self.ids());
        format!(
            "{command}: unknown recipe \"{id}\".{near} Run `codemap recipes <term>` to search the catalog."
        )
    }

    /// What to say about recipes that can't be used, without the one that was
    /// asked for: its problem is the answer.
    pub fn notes(&self, asked: Option<&str>) -> Vec<String> {
        let others = self.broken.iter().filter(|(id, _)| Some(&**id) != asked);
        others.map(|(_, problem)| format!("codemap: skipped a recipe. {problem}")).collect()
    }
}

fn bundled(id: &str) -> Option<Recipe> {
    let (id, sql, about) = BUNDLED.iter().find(|(known, ..)| *known == id)?;
    let at = Path::new("templates/recipes").join(id);
    let recipe = Recipe::parse(id, (*sql).to_owned(), Some(about), &at);
    Some(recipe.expect("a test reads all recipes of codemap").with_row_limit())
}

fn ids_in(folder: &Path) -> Vec<String> {
    let entries = folder.read_dir().into_iter().flatten().flatten();
    let names = entries.filter_map(|entry| entry.file_name().into_string().ok());
    let ids = names.filter_map(|name| Some(name.strip_suffix(".sql")?.to_owned()));
    let mut ids: Vec<String> = ids.filter(|id| !id.is_empty()).collect();
    ids.sort_by(|a, b| locale_compare(a, b));
    ids
}

/// Who brings a recipe.
#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
#[schemars(rename = "RecipeSource")]
enum Source {
    Bundled,
    Project,
}

/// A recipe in the list that `codemap recipes --json` prints.
#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "RecipeEntry")]
pub struct Entry<'a> {
    id: &'a str,
    /// The first line of its text.
    description: &'a str,
    category: &'a str,
    /// A command that runs it.
    example: String,
    sql: &'a str,
    anchor: crate::Anchor,
    source: Source,
    #[serde(skip_serializing_if = "Option::is_none")]
    /// Its text, as Markdown.
    body: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<ActionSchema>")]
    actions: Option<&'a [crate::Action]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    params: Option<&'a [Param]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<&'a crate::Plan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    measure: Option<&'a crate::Measure>,
    #[serde(skip_serializing_if = "Option::is_none")]
    group: Option<&'a crate::Group>,
    /// It takes the place of a recipe of codemap.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    shadows: bool,
    #[serde(flatten)]
    recency: Recency,
}

impl Recipe {
    pub fn title(&self) -> &str {
        self.description.as_deref().unwrap_or(&self.id)
    }

    pub fn category(&self) -> &str {
        let other = if self.is_own { "Project recipes" } else { "Other" };
        self.category.as_deref().unwrap_or(other)
    }

    /// A command that runs it.
    pub fn example(&self) -> String {
        let mut command = format!("codemap query --recipe {}", quoted(&self.id));
        let needed = |param: &&Param| param.required == Some(true) && param.default.is_none();
        for param in self.params().iter().filter(needed) {
            let value = match param.kind {
                ParamKind::String => "example",
                ParamKind::Number => "1",
                ParamKind::Boolean => "true",
            };
            command.push_str(" --params ");
            command.push_str(&quoted(&format!("{}={value}", param.name)));
        }
        command
    }

    /// For the list of recipes. `recency` is when it ran last.
    pub fn entry(&self, recency: Recency) -> Entry<'_> {
        Entry {
            id: &self.id,
            description: self.title(),
            category: self.category(),
            example: self.example(),
            sql: &self.sql,
            anchor: self.anchor(),
            source: if self.is_own { Source::Project } else { Source::Bundled },
            body: self.body.as_deref(),
            actions: self.actions.as_deref(),
            params: self.params.as_deref(),
            plan: self.plan.as_ref(),
            measure: self.measure.as_ref(),
            group: self.group.as_ref(),
            shadows: self.shadows,
            recency,
        }
    }

    /// Lines about its parameters, for a person.
    pub fn details(&self) -> Vec<String> {
        let mut lines = Vec::new();
        if let Some(measure) = &self.measure {
            lines.push(format!("Measures {} of {} (--position)", measure.column, measure.things));
        }
        if self.params().is_empty() {
            lines.push("No parameters".to_owned());
        }
        lines.extend(self.params().iter().map(|param| {
            let Param { name, kind, required, default, description, .. } = param;
            let need = if *required == Some(true) { "required" } else { "optional" };
            let default = default.as_ref().map(|value| match value {
                Value::String(_) => format!(", default {value}"),
                value => format!(", default {}", text_of(value)),
            });
            let about = description.as_ref().map(|about| format!("  {about}"));
            format!(
                "{name} ({}, {need}{}){}",
                kind.name(),
                default.unwrap_or_default(),
                about.filter(|about| about.len() > 2).unwrap_or_default()
            )
        }));
        lines.push(self.example());
        lines
    }
}

fn quoted(arg: &str) -> String {
    let is_plain = |c: char| c.is_ascii_alphanumeric() || "_=.%-".contains(c);
    if !arg.is_empty() && arg.chars().all(is_plain) {
        return arg.to_owned();
    }
    format!("'{}'", arg.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn own(files: &[(&str, &str)]) -> Catalog {
        let state = tempfile::tempdir().unwrap();
        let folder = state.path().join("recipes");
        fs::create_dir(&folder).unwrap();
        for (name, text) in files {
            fs::write(folder.join(name), text).unwrap();
        }
        Catalog::load(state.path())
    }

    #[test]
    fn reads_all_recipes_of_codemap() {
        let recipes = Catalog::default().all();
        assert_eq!(recipes.len(), BUNDLED.len());
        assert!(recipes.iter().all(|recipe| recipe.description.is_some()));
    }

    #[test]
    fn a_recipe_of_the_project_comes_first_even_when_it_is_broken() {
        let catalog = own(&[
            ("fan-in.sql", "SELECT 1"),
            ("fan-out.sql", "DELETE FROM files"),
            ("mine.sql", "-- only a comment"),
        ]);
        let fan_in = catalog.find("fan-in").unwrap();
        assert!(fan_in.shadows && fan_in.is_own);
        assert!(catalog.find("fan-out").is_none());
        assert!(!catalog.ids().contains(&"fan-out"));
        let unknown = catalog.unknown("fan-out", "codemap");
        assert!(unknown.contains("fan-out.sql starts with \"DELETE\""), "{unknown}");
        assert_eq!(catalog.notes(Some("fan-out")).len(), 1);
        assert!(catalog.notes(None)[1].contains("mine.sql is empty"));
        assert_eq!(
            catalog.unknown("stale-imports", "codemap"),
            "codemap: \"stale-imports\" is now called \"unused-imports\"."
        );
    }
}
