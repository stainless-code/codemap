use std::fs;
use std::path::Path;

use codemap_answers::sql;
use codemap_text::js;
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::frontmatter;

/// What to do with the rows, for agents. `type`, and perhaps `description`,
/// `command` and `auto_fixable`, in the order of the file.
pub type Action = Map<String, Value>;

/// What to do with the rows, for agents.
#[derive(JsonSchema)]
#[schemars(rename = "RecipeAction")]
#[expect(dead_code, reason = "it only describes an `Action`")]
pub struct ActionSchema {
    /// What it is for, such as `review-uses`.
    r#type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    /// Whether the edits may be applied without a person.
    #[serde(skip_serializing_if = "Option::is_none")]
    auto_fixable: Option<bool>,
}

#[derive(Clone, Debug)]
pub struct Recipe {
    pub id: String,
    pub sql: String,
    /// The first line of the text.
    pub description: Option<String>,
    pub body: Option<String>,
    pub actions: Option<Vec<Action>>,
    pub params: Option<Vec<Param>>,
    pub category: Option<String>,
    pub identity: Option<Identity>,
    /// What the file says. [`Recipe::anchor`] always has an answer.
    pub own_anchor: Option<Anchor>,
    pub plan: Option<Plan>,
    pub measure: Option<Measure>,
    pub group: Option<Group>,
    /// From the project, not from codemap.
    pub is_own: bool,
    /// Whether it takes the place of one of codemap.
    pub shadows: bool,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "RecipeParam")]
pub struct Param {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: ParamKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<Value>,
    /// The value with which it leaves out no row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_limit: Option<Value>,
    /// It changes what is measured, not which rows there are.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub changes_value: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub things: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "RecipeParamKind")]
#[serde(rename_all = "lowercase")]
pub enum ParamKind {
    String,
    Number,
    Boolean,
}

/// What a recipe asks about, which decides which files it needs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "RecipeAnchor")]
#[serde(rename_all = "lowercase")]
pub enum Anchor {
    Symbol,
    File,
    Global,
}

/// Which files around the anchor it needs too.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "RecipePlan")]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub scope: Scope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub depth_param: Option<String>,
    pub prefix_params: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "RecipePlanScope")]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Neighbours,
    Importers,
    Calls,
    Ancestors,
    Descendants,
}

/// For recipes that measure something: the column with the number, what it is
/// a number of, and the columns that say which one.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "RecipeMeasure")]
pub struct Measure {
    pub column: String,
    pub things: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// For recipes with several rows for one finding.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "RecipeGroup")]
pub struct Group {
    pub column: String,
    pub noun: String,
}

/// What makes a row the same one in another index.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(untagged)]
#[schemars(rename = "RowIdentity")]
pub enum Identity {
    Columns(Vec<String>),
    AllExcept { except: String },
}

impl Recipe {
    /// `about` is the text beside the SQL. `at` is where both are, for the
    /// texts of refusals, without the extension.
    pub(crate) fn parse(
        id: &str,
        sql: String,
        about: Option<&str>,
        at: &Path,
    ) -> Result<Self, String> {
        check_sql(id, &sql, at)?;
        let mut recipe = Self {
            id: id.to_owned(),
            sql,
            description: None,
            body: None,
            actions: None,
            params: None,
            category: None,
            identity: None,
            own_anchor: None,
            plan: None,
            measure: None,
            group: None,
            is_own: false,
            shadows: false,
        };
        if let Some(about) = about {
            let (head, body) = frontmatter::split(about);
            if let Some(head) = head {
                frontmatter::read(head, &mut recipe).map_err(|problem| {
                    format!("Recipe \"{id}\" at {}: {problem}", with_extension(at, "md"))
                })?;
            }
            recipe.description = first_line(body);
            recipe.body = Some(body.to_owned());
        }
        Ok(recipe)
    }

    pub(crate) fn read(folder: &Path, id: &str) -> Result<Self, String> {
        let at = folder.join(id);
        let read = |extension| {
            let path = with_extension(&at, extension);
            fs::read(&path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned()).map_err(
                |error| {
                    let sql = with_extension(&at, "sql");
                    format!("Recipe \"{id}\" at {sql}: can't read {path}: {error}")
                },
            )
        };
        let about = Path::new(&with_extension(&at, "md")).exists().then(|| read("md"));
        let recipe = Self::parse(id, read("sql")?, about.transpose()?.as_deref(), &at)?;
        Ok(Self { is_own: true, ..recipe })
    }

    pub fn anchor(&self) -> Anchor {
        self.own_anchor.unwrap_or_else(|| frontmatter::anchor_of(self.params()))
    }

    /// Whether an action says that its rows may be applied without a person.
    /// Nothing without actions.
    pub fn auto_fixable(&self) -> Option<bool> {
        let actions = self.actions.as_ref().filter(|actions| !actions.is_empty())?;
        Some(actions.iter().any(|action| action.get("auto_fixable") == Some(&Value::Bool(true))))
    }

    pub fn params(&self) -> &[Param] {
        self.params.as_deref().unwrap_or_default()
    }
}

/// An id may have dots, so `Path::with_extension` would cut it.
fn with_extension(at: &Path, extension: &str) -> String {
    format!("{}.{extension}", at.display())
}

const WRITES: [&str; 12] = [
    "INSERT", "UPDATE", "DELETE", "DROP", "CREATE", "ALTER", "ATTACH", "DETACH", "REPLACE",
    "TRUNCATE", "VACUUM", "PRAGMA",
];

fn check_sql(id: &str, sql: &str, at: &Path) -> Result<(), String> {
    let at = || with_extension(at, "sql");
    if sql::tokens(sql).is_empty() {
        return Err(format!(
            "Recipe \"{id}\" at {} is empty (no SQL after stripping -- comments and whitespace).",
            at()
        ));
    }
    match sql::first_keyword(sql) {
        Some(word) if WRITES.contains(&&*word) => Err(format!(
            "Recipe \"{id}\" at {} starts with \"{word}\" — recipes must be read-only. Use `codemap query --save-baseline` for capturing rows; the runtime PRAGMA query_only=1 guard would also reject this at execution time.",
            at()
        )),
        _ => Ok(()),
    }
}

fn first_line(text: &str) -> Option<String> {
    let line = text.split('\n').map(js::trim).find(|line| !line.is_empty())?;
    let heading = line.trim_start_matches('#');
    let is_heading = heading.len() < line.len() && heading.starts_with(js::is_space);
    Some(if is_heading { js::trim(heading) } else { line }.to_owned())
}
