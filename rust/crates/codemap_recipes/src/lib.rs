//! Recipes: SQL with a name, parameters and a description. Codemap brings some,
//! and a project can have its own in `.codemap/recipes`.

mod actions;
mod aliases;
mod catalog;
mod frontmatter;
mod params;
mod recency;
mod recipe;

pub use aliases::ALIASES;
pub use catalog::{Catalog, Entry, new_name};
pub use frontmatter::{FILE_PARAMS, SYMBOL_PARAMS};
pub use params::{Resolved, Values, is_list_limit, no_limits, parse_values, read_typed};
pub use recency::{Recency, read_recency, record_run};
pub use recipe::{
    Action, ActionSchema, Anchor, Group, Identity, Measure, Param, ParamKind, Plan, Recipe, Scope,
};
