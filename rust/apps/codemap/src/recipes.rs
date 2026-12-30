//! `codemap recipes`

use std::collections::BTreeMap;
use std::process::ExitCode;

use codemap_project::state;
use codemap_recipes::{Catalog, Recipe, read_recency};
use codemap_text::js;
use serde_json::Value;

use crate::Project;
use crate::output::{fail, note, print};

const USAGE: &str = "Usage: codemap recipes [<term>] [--json]";
const HELP: &str = r#"

Lists bundled and project recipes by category. With a term, searches ids and
descriptions without case sensitivity and shows parameters and an example.
Every entry shows the anchor the scoped-index planner uses: symbol, file, or
global. --json includes it as "anchor", sourced from the recipe's frontmatter
or derived from its params.
  --json     Print the matching catalog entries as a JSON array.
  --help, -h Show this help.

Example: codemap recipes "call sites""#;

pub(crate) fn run(project: &Project) -> ExitCode {
    let args = &project.args.rest[1..];
    let is_json = args.iter().any(|arg| arg == "--json");
    let term = match read(args) {
        Ok(Some(term)) => js::trim(term).to_lowercase(),
        Ok(None) => {
            print(format!("{USAGE}{HELP}"));
            return ExitCode::SUCCESS;
        }
        Err(reason) if is_json => return fail(format!("codemap recipes: {reason}"), true),
        Err(reason) => return fail(format!("codemap recipes: {reason}\n{USAGE}"), false),
    };
    let state_dir = project.state_dir();
    let catalog = Catalog::load(&state_dir);
    catalog.notes(None).iter().for_each(note);
    let mut recipes = catalog.all();
    recipes.retain(|recipe| {
        [&recipe.id, recipe.title()].iter().any(|text| text.to_lowercase().contains(&term))
    });
    if is_json {
        let database = state_dir.join(state::DATABASE);
        let entries = recipes.iter().map(Recipe::to_json).collect();
        print(js::stringify_pretty(&with_recency(entries, &database)));
    } else if recipes.is_empty() {
        print("No recipes match. Run `codemap recipes` to browse the catalog.");
    } else {
        print(by_category(&recipes, !term.is_empty()));
    }
    ExitCode::SUCCESS
}

/// The search term, or nothing if someone asks for help.
fn read(args: &[String]) -> Result<Option<&str>, String> {
    let end = args.iter().position(|arg| arg == "--").unwrap_or(args.len());
    let (options, texts) = args.split_at(end);
    let mut terms: Vec<&String> = Vec::new();
    for arg in options {
        match &**arg {
            "--help" | "-h" => return Ok(None),
            "--json" => {}
            option if option.len() > 1 && option.starts_with('-') => {
                return Err(format!("Unknown option '{option}'."));
            }
            _ => terms.push(arg),
        }
    }
    terms.extend(texts.iter().skip(1));
    match terms[..] {
        [] => Ok(Some("")),
        [term] => Ok(Some(term)),
        _ => Err("Quote a search term that contains spaces.".to_owned()),
    }
}

/// When each recipe ran last. Without an index, nobody knows.
fn with_recency(mut entries: Vec<Value>, database: &std::path::Path) -> Value {
    let runs = database
        .exists()
        .then(|| codemap_db::open_read_only(database).and_then(|db| read_recency(&db)).ok())
        .flatten()
        .unwrap_or_default();
    for entry in entries.iter_mut().filter_map(Value::as_object_mut) {
        let recency = entry["id"].as_str().and_then(|id| runs.get(id)).copied().unwrap_or_default();
        entry.insert("last_run_at".to_owned(), recency.last_run_at.into());
        entry.insert("run_count".to_owned(), recency.run_count.into());
    }
    entries.into()
}

fn by_category(recipes: &[Recipe], has_details: bool) -> String {
    let mut categories: BTreeMap<&str, Vec<String>> = BTreeMap::new();
    for recipe in recipes {
        let anchor = recipe.anchor().name();
        let lines = categories.entry(recipe.category()).or_default();
        lines.push(format!("  {}  {}  (anchor: {anchor})", recipe.id, recipe.title()));
        if has_details {
            lines.extend(recipe.details().iter().map(|line| format!("    {line}")));
        }
    }
    let texts: Vec<String> = categories
        .iter()
        .map(|(category, lines)| format!("{category}\n{}", lines.join("\n")))
        .collect();
    texts.join("\n\n")
}
