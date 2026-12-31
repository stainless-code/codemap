//! What a server can be read: texts for agents, the schema, recipes, files.

use std::path::Path;

use codemap_agents::{MCP_INSTRUCTIONS, Skill, rule};
use codemap_db::open_read_only;
use codemap_index::Need;
use codemap_project::paths;
use codemap_query::read_schema;
use codemap_recipes::{Catalog, read_recency};
use codemap_search::file;
use codemap_text::{js, removed_message};
use serde_json::{Value, json};

use crate::answer::{Failure, with_member};
use crate::checkout::{Call, Checkout};

pub(crate) const START: &str = "codemap://";

const MARKDOWN: &str = "text/markdown";
const JSON: &str = "application/json";

#[derive(Debug)]
pub(crate) struct Resource {
    pub(crate) content_type: &'static str,
    pub(crate) text: String,
}

impl Resource {
    /// For one about another worktree than the server's own.
    pub(crate) fn about(self, worktree: &str) -> Self {
        let text = with_member(&self.text, "worktree", &js::stringify(worktree));
        Self { text: text.unwrap_or(self.text), ..self }
    }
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

/// The path of `codemap://files/{path}`, if it is a full one.
pub(crate) fn full_path(uri: &str) -> Option<String> {
    let path = percent_decoded(uri.strip_prefix(START)?.strip_prefix("files/")?)?;
    Path::new(&path).is_absolute().then_some(path)
}

/// Nothing if there is no such resource.
pub(crate) fn read(
    checkout: &Checkout,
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
            "schema" => schema(checkout, call).map(Some),
            "recipes" => Ok(Some(recipes(&checkout.catalog()))),
            _ => Ok(None),
        },
        Some(("skill", "full")) => markdown(Skill::default().full(&checkout.catalog())),
        Some(("skill", topic)) => Ok(Skill::default().topic(topic).map(|topic| Resource {
            content_type: MARKDOWN,
            text: topic.text(&checkout.catalog()),
        })),
        Some(("recipes", id)) => recipe(checkout, id, call),
        Some(("files", path)) => file(checkout, path, call),
        Some(_) => Ok(None),
    }
}

/// What the index knows about a file.
fn file(checkout: &Checkout, encoded: &str, call: &Call) -> Result<Option<Resource>, Failure> {
    let Some(path) = percent_decoded(encoded) else { return Ok(None) };
    let need = Need { reader: "codemap://files", churn: false, no_update: false };
    let open = checkout.index.open(&call.config, &need, call)?;
    let path = paths::in_project(&call.config.root, &path);
    let found = file::describe(&open.db, &path).map_err(|error| Failure::of_index(&error))?;
    Ok(found.map(|found| {
        let mut text = js::stringify(&found);
        if open.has_news && open.freshness.warning.is_some() {
            let freshness = js::stringify(&open.freshness);
            text = with_member(&text, "index_freshness", &freshness).unwrap_or(text);
        }
        Resource { content_type: JSON, text }
    }))
}

/// `decodeURIComponent`
pub(crate) fn percent_decoded(text: &str) -> Option<String> {
    let mut parts = text.split('%');
    let mut bytes = parts.next()?.as_bytes().to_vec();
    for part in parts {
        let (digits, rest) = part.split_at_checked(2)?;
        if !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        bytes.push(u8::from_str_radix(digits, 16).ok()?);
        bytes.extend(rest.as_bytes());
    }
    String::from_utf8(bytes).ok()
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

fn recipe(checkout: &Checkout, id: &str, call: &Call) -> Result<Option<Resource>, Failure> {
    let catalog = checkout.catalog();
    let Some(recipe) = catalog.find(id) else {
        let problem = catalog.problem(id).map(|problem| Failure::new(404, problem));
        return problem.map_or(Ok(None), Err);
    };
    let runs = open_read_only(&call.config.database).and_then(|db| read_recency(&db));
    let recency = runs.ok().and_then(|runs| runs.get(id).copied()).unwrap_or_default();
    Ok(Some(Resource { content_type: JSON, text: js::stringify(&recipe.entry(recency)) }))
}

fn schema(checkout: &Checkout, call: &Call) -> Result<Resource, Failure> {
    let text = if let Some(text) = checkout.schema.get() {
        text.clone()
    } else {
        let need = Need { reader: "codemap://schema", churn: false, no_update: false };
        let open = checkout.index.open(&call.config, &need, call)?;
        let tables = read_schema(&open.db)
            .map_err(|error| Failure::new(500, codemap_db::message(&error)))?;
        checkout.schema.get_or_init(|| js::stringify(&tables)).clone()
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
    use crate::tools::Tool;

    /// Words of the start text that stand in answers, not in questions.
    const IN_ANSWERS: [&str; 5] = ["is_entry_file", "null", "signal_id", "truncation", "warning"];

    /// Written by `src/serve-cases.test.ts`.
    const CASES: &str = include_str!("../tests/resources.json");

    #[test]
    fn decodes_as_a_browser_does() {
        assert_eq!(percent_decoded("codemap%3A%2F%2Fa b").as_deref(), Some("codemap://a b"));
        assert_eq!(percent_decoded("%C3%BC").as_deref(), Some("ü"));
        for broken in ["%", "%4", "%zz", "%+1", "%C3", "%ü"] {
            assert_eq!(percent_decoded(broken), None, "{broken}");
        }
    }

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

    /// An agent does what these texts say, and gets an error for a wrong name.
    #[test]
    fn the_texts_for_agents_name_only_what_there_is() {
        let recipes = Catalog::default().all();
        let tools = Tool::all();
        let mut words = IN_ANSWERS.map(str::to_owned).to_vec();
        for tool in tools {
            words.push(tool.name().to_owned());
            words.extend(tool.schema()["properties"].as_object().unwrap().keys().cloned());
        }
        words.extend(
            recipes
                .iter()
                .flat_map(|recipe| recipe.params.iter().flatten())
                .map(|param| param.name.clone()),
        );

        let about_tools =
            tools.iter().map(|tool| tool.definition()["description"].as_str().unwrap());
        for text in about_tools.chain([MCP_INSTRUCTIONS]) {
            // The shortest cut that a client documents:
            // https://code.claude.com/docs/en/mcp#for-mcp-server-authors
            assert!(text.chars().count() <= 2048, "{text}");
            for code in text.split('`').skip(1).step_by(2) {
                let is_made_of =
                    |more: char| code.chars().all(|c| c.is_ascii_lowercase() || c == more);
                if let Some(path) = code.strip_prefix(START) {
                    assert!(fixed().iter().any(|entry| entry.path == path), "{code}");
                } else if code.contains('-') && is_made_of('-') {
                    let recipe = recipes.iter().find(|recipe| recipe.id == code);
                    let params = recipe.expect(code).params.iter().flatten();
                    for limit in params.filter(|param| param.name == "row_limit") {
                        let everything = limit.no_limit.as_ref().and_then(Value::as_f64);
                        assert_eq!(everything, Some(-1.0), "{code}");
                    }
                } else if text == MCP_INSTRUCTIONS && is_made_of('_') {
                    assert!(words.iter().any(|word| word == code), "{code}");
                }
            }
        }
    }

    #[test]
    fn names_what_replaced_a_resource() {
        assert_eq!(unknown("codemap://nope"), "unknown resource \"codemap://nope\".");
        assert!(unknown("codemap://symbols/a").starts_with("\"symbols\" was removed: use `show`"));
    }
}
