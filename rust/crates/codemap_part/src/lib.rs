//! Which files of a project a question needs. An index of only those answers it
//! long before one of the whole project is there.
//!
//! Nothing here reads an index. The files are looked through as text, which finds
//! too many of them rather than too few.

mod anchors;
mod importers;
mod mentions;
mod specifiers;

use codemap_modules::Modules;
use codemap_project::{Config, Refusal, find_files};
use codemap_recipes::{Anchor, Plan, Recipe, SYMBOL_PARAMS, Scope, Values};
use codemap_text::js;
use importers::Around;
use serde_json::Value;

pub use anchors::{Note, NoteKind};

/// A question, as far as it says which files matter.
#[derive(Clone, Debug)]
pub enum Question {
    /// Rows of files that have one of these names in them.
    Mentions(Vec<String>),
    /// Something about the files that `values` name, and about those that `plan`
    /// adds to them.
    Files { values: Values, plan: Option<Plan> },
    /// Which tests a change of these files concerns. That also leads through
    /// packages which are imported by their name.
    Affected { changed: Vec<String>, max_depth: u32 },
    /// Something about names, which also leads to other files.
    Names,
    /// Something about the whole project.
    All,
}

/// Recipes of codemap that only read files with the name, unless one of these
/// parameters has a value.
const READS_MENTIONS: [(&str, Option<&str>); 4] = [
    ("find-call-sites", None),
    ("find-import-sites", Some("module")),
    ("find-jsx-usages", None),
    ("find-references", None),
];

impl Question {
    pub fn of_recipe(recipe: &Recipe, values: &Values) -> Self {
        match recipe.anchor() {
            Anchor::Global => Self::All,
            Anchor::File => Self::Files { values: values.clone(), plan: recipe.plan.clone() },
            Anchor::Symbol => {
                let is_empty = |param: &str| match values.get(param) {
                    None | Some(Value::Null) => true,
                    Some(value) => value == "",
                };
                let reads_mentions = !recipe.is_own
                    && READS_MENTIONS
                        .iter()
                        .any(|(id, other)| *id == recipe.id && other.is_none_or(is_empty));
                if reads_mentions { Self::mentions(values) } else { Self::Names }
            }
        }
    }

    /// About the names in `values`: `save` for `Store.save`: the code around it may name the store in another way.
    pub fn mentions(values: &Values) -> Self {
        let mut names: Vec<String> = Vec::new();
        for value in SYMBOL_PARAMS.iter().filter_map(|param| values.get(*param)?.as_str()) {
            let name = value.split('.').map(js::trim).rfind(|part| !part.is_empty());
            if let Some(name) = name.filter(|name| !names.iter().any(|known| known == name)) {
                names.push(name.to_owned());
            }
        }
        Self::Mentions(names)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Choice {
    pub files: Files,
    /// All of them, if somebody had to look.
    pub project: Vec<String>,
    /// What the question names: files, folders or names.
    pub anchors: Vec<String>,
    /// About each of them that leads to no file.
    pub notes: Vec<Note>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Files {
    /// In the order of the project.
    Only(Vec<String>),
    All(Reason),
}

/// Why a question needs the whole project.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    Global,
    NoAnchor,
    /// None of the files that it names can be read.
    AnchorsRejected,
    /// It names a deleted file, and nobody knows whether some imports meant it.
    UnresolvedImports,
    /// It follows more than imports.
    NeedsIndex,
    /// The code doesn't have to spell the name: `default`.
    NotSearchable,
    /// So many files have the name that all of them take no longer.
    TooCommon,
}

/// Reads the files of the project, so ask only if there is no complete index.
pub fn choose(config: &Config, modules: &Modules, question: &Question) -> Result<Choice, Refusal> {
    let all = |reason| {
        let files = Files::All(reason);
        Ok(Choice { files, project: Vec::new(), anchors: Vec::new(), notes: Vec::new() })
    };
    let around = |values, plan, through_packages| {
        let project = find_files(config)?.paths;
        let around = Around { root: &config.root, modules, project: &project, through_packages };
        let (files, anchors, notes) = around.find(values, plan);
        Ok(Choice { files, project, anchors, notes })
    };
    match question {
        Question::All => all(Reason::Global),
        Question::Names => all(Reason::NeedsIndex),
        Question::Mentions(names) if names.is_empty() => all(Reason::NoAnchor),
        Question::Mentions(names) if !names.iter().all(|name| mentions::is_spelled_out(name)) => {
            all(Reason::NotSearchable)
        }
        Question::Mentions(names) => {
            let project = find_files(config)?.paths;
            let files = mentions::find(&config.root, &project, names);
            let files = if mentions::are_too_common(files.len(), project.len()) {
                Files::All(Reason::TooCommon)
            } else {
                Files::Only(files)
            };
            Ok(Choice { files, project, anchors: names.clone(), notes: Vec::new() })
        }
        Question::Files { values, plan } => around(values, plan.as_ref(), false),
        Question::Affected { changed, max_depth } => {
            // With the first step that is too many, which the answer mentions.
            let steps = max_depth.saturating_add(1);
            let values = Values::from_iter([
                ("changed_files".to_owned(), changed.join("\n").into()),
                ("max_depth".to_owned(), steps.into()),
            ]);
            let plan = Plan {
                scope: Scope::Importers,
                depth_param: Some("max_depth".to_owned()),
                prefix_params: Vec::new(),
            };
            around(&values, Some(&plan), true)
        }
    }
}
