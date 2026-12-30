//! What a server can be read: texts for agents, the schema, recipes, files.

use codemap_agents::{MCP_INSTRUCTIONS, Skill, rule};
use codemap_db::open_read_only;
use codemap_index::Need;
use codemap_query::read_schema;
use codemap_recipes::{Catalog, read_recency};
use codemap_text::{js, removed_message};
use serde_json::{Value, json};

use crate::answer::Failure;
use crate::server::{Call, Server};

pub(crate) const START: &str = "codemap://";

const MARKDOWN: &str = "text/markdown";
const JSON: &str = "application/json";

#[derive(Debug)]
pub(crate) struct Resource {
    pub(crate) content_type: &'static str,
    pub(crate) text: String,
}

struct Entry {
    path: String,
    description: String,
}

/// All but the recipes and the files, which depend on the project.
fn fixed() -> Vec<Entry> {
    let entry = |path: &str, description: &str| Entry {
        path: path.to_owned(),
        description: description.to_owned(),
    };
    let mut entries = vec![
        entry(
            "recipes",
            "Every recipe of this project: id, one sentence, params. One recipe with its SQL and what to know about its rows: `codemap://recipes/<id>`.",
        ),
        entry(
            "schema",
            "DDL of every table and view in the codemap index (default `.codemap/index.db`; cached after first read from sqlite_schema), and of the temporary tables `hits`, `file_mentions` and `module_object_uses`.",
        ),
        entry(
            "skill",
            "Topic index of the codemap skill: one line per topic with when to fetch it and how. Same text as `codemap skill`.",
        ),
        entry(
            "skill/full",
            "Full text of the assembled codemap skill. Same text as `codemap skill --full`.",
        ),
    ];
    entries.extend(Skill::default().topics.iter().map(|topic| {
        let description = format!("Codemap skill topic `{}`: {}", topic.id, topic.when);
        entry(&format!("skill/{}", topic.id), &description)
    }));
    entries.push(entry(
        "rule",
        "Full text of the assembled codemap rule (always-on priming for agents in the indexed project).",
    ));
    entries.push(entry("mcp-instructions", "The text that the MCP server sends at the start."));
    entries
}

const FILE: &str = "Per-file roll-up: symbols, imports, exports, coverage. Encode `{path}` URI-style. Reads live (no caching).";
const RECIPE: &str = "Single recipe by id: {id, description, body?, sql, actions?, source, shadows?}. Replaces `codemap query --print-sql <id>` for agents; carries provenance fields so agents see when a project-local recipe overrides a bundled one.";

/// The answer to `resources/list`
pub(crate) fn list(catalog: &Catalog) -> Value {
    let mut entries: Vec<Value> = fixed()
        .iter()
        .map(|Entry { path, description }| {
            let (uri, name) = (format!("{START}{path}"), path.replacen('/', "-", 1));
            json!({ "uri": uri, "name": name, "description": description })
        })
        .collect();
    entries.extend(catalog.all().iter().map(|recipe| {
        json!({
            "description": recipe.title(),
            "mimeType": JSON,
            "uri": format!("{START}recipes/{}", recipe.id),
            "name": recipe.id,
        })
    }));
    json!({ "resources": entries })
}

/// The answer to `resources/templates/list`
pub(crate) fn templates() -> Value {
    let template = |name: &str, uri: &str, description: &str| json!({ "name": name, "uriTemplate": uri, "description": description, "mimeType": JSON });
    json!({
        "resourceTemplates": [
            template("recipe", "codemap://recipes/{id}", RECIPE),
            template("file", "codemap://files/{+path}", FILE),
        ],
    })
}

/// The list over HTTP
pub(crate) fn list_for_http(catalog: &Catalog) -> Value {
    let files = Entry { path: "files/{path}".to_owned(), description: FILE.to_owned() };
    let recipes = catalog.all().into_iter().map(|recipe| Entry {
        path: format!("recipes/{}", recipe.id),
        description: recipe.title().to_owned(),
    });
    let entries: Vec<Value> = fixed()
        .into_iter()
        .chain([files])
        .chain(recipes)
        .map(|entry| json!({ "uri": format!("{START}{}", entry.path), "description": entry.description }))
        .collect();
    json!({ "resources": entries })
}

/// Nothing if there is no such resource.
pub(crate) fn read(
    server: &'static Server,
    uri: &str,
    call: &Call,
) -> Result<Option<Resource>, Failure> {
    let markdown = |text: String| Ok(Some(Resource { content_type: MARKDOWN, text }));
    let Some(path) = uri.strip_prefix(START) else { return Ok(None) };
    match path.split_once('/') {
        None => match path {
            "skill" => markdown(Skill::default().index()),
            "rule" => markdown(rule()),
            "mcp-instructions" => markdown(MCP_INSTRUCTIONS.to_owned()),
            "schema" => schema(server, call).map(Some),
            "recipes" => Ok(Some(recipes(&server.catalog()))),
            _ => Ok(None),
        },
        Some(("skill", "full")) => markdown(Skill::default().full(&server.catalog())),
        Some(("skill", topic)) => Ok(Skill::default()
            .topic(topic)
            .map(|topic| Resource { content_type: MARKDOWN, text: topic.text(&server.catalog()) })),
        Some(("recipes", id)) => recipe(server, id, call),
        Some(("files", _)) => Err(not_yet("files")),
        Some(_) => Ok(None),
    }
}

fn not_yet(what: &str) -> Failure {
    Failure::new(501, format!("This version of codemap doesn't have {START}{what} yet."))
}

/// Short, because an agent reads all of it to choose one.
fn recipes(catalog: &Catalog) -> Resource {
    let entries = catalog.all().into_iter().map(|recipe| {
        let params = recipe.params().iter().map(|param| {
            let mut entry = json!({ "name": param.name, "type": param.kind });
            if let Some(required) = param.required {
                entry["required"] = required.into();
            }
            if let Some(default) = &param.default {
                entry["default"] = default.clone();
            }
            entry
        });
        let params: Value = params.collect();
        json!({ "id": recipe.id, "description": recipe.title(), "params": params })
    });
    Resource { content_type: JSON, text: js::stringify(&entries.collect::<Vec<_>>()) }
}

fn recipe(server: &Server, id: &str, call: &Call) -> Result<Option<Resource>, Failure> {
    let catalog = server.catalog();
    let Some(recipe) = catalog.find(id) else {
        let problem = catalog.problem(id).map(|problem| Failure::new(404, problem));
        return problem.map_or(Ok(None), Err);
    };
    let mut entry = recipe.to_json();
    let runs = open_read_only(&call.config.database).and_then(|db| read_recency(&db));
    let recency = runs.ok().and_then(|runs| runs.get(id).copied()).unwrap_or_default();
    entry["last_run_at"] = recency.last_run_at.into();
    entry["run_count"] = recency.run_count.into();
    Ok(Some(Resource { content_type: JSON, text: js::stringify(&entry) }))
}

fn schema(server: &'static Server, call: &Call) -> Result<Resource, Failure> {
    let text = if let Some(text) = server.schema.get() {
        text.clone()
    } else {
        let need = Need { reader: "codemap://schema", churn: false, no_update: false };
        let open = server.index.open(&call.config, &need, call)?;
        let tables = read_schema(&open.db)
            .map_err(|error| Failure::new(500, codemap_db::message(&error)))?;
        server.schema.get_or_init(|| js::stringify(&tables)).clone()
    };
    Ok(Resource { content_type: JSON, text })
}

/// What an unknown name was in an earlier version.
pub(crate) fn unknown(uri: &str) -> String {
    let path = uri.strip_prefix(START).unwrap_or(uri);
    let name = path.split('/').next().unwrap_or(path);
    removed_message(name).unwrap_or_else(|| format!("unknown resource \"{uri}\"."))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Written by `src/serve-cases.test.ts`.
    const CASES: &str = include_str!("../tests/resources.json");

    #[test]
    fn lists_what_the_typescript_version_lists() {
        let cases: Value = serde_json::from_str(CASES).unwrap();
        let mut listed = list(&Catalog::default());
        let is_recipe = |entry: &Value| entry["mimeType"] == JSON;
        listed["resources"].as_array_mut().unwrap().retain(|entry| !is_recipe(entry));
        assert_eq!(listed["resources"].to_string(), cases["resources"].to_string());
        assert_eq!(
            templates()["resourceTemplates"].to_string(),
            cases["resourceTemplates"].to_string()
        );
    }

    #[test]
    fn names_what_replaced_a_resource() {
        assert_eq!(unknown("codemap://nope"), "unknown resource \"codemap://nope\".");
        assert!(unknown("codemap://symbols/a").starts_with("\"symbols\" was removed: use `show`"));
    }
}
