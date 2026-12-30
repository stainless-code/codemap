//! What a server can be asked, in the words that agents read.

mod apply;
mod arguments;
mod impact;
mod query;

use std::env;
use std::sync::LazyLock;

pub(crate) use arguments::check;
use codemap_text::{js, removed_message};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::answer::{Answer, Failure};
use crate::log;
use crate::server::{Call, Server};

/// The answer to `tools/list`. Written by `src/serve-cases.test.ts`, as long as
/// the TypeScript version decides.
const TOOLS: &str = include_str!("tools.json");

static ALL: LazyLock<Vec<Tool>> = LazyLock::new(|| {
    let Ok(Value::Object(mut list)) = serde_json::from_str(TOOLS) else {
        unreachable!("a test reads the list")
    };
    let Some(Value::Array(tools)) = list.shift_remove("tools") else {
        unreachable!("a test reads the list")
    };
    tools.into_iter().map(Tool).collect()
});

/// A tool as MCP lists it.
#[derive(Debug)]
pub(crate) struct Tool(Value);

impl Tool {
    pub(crate) fn all() -> &'static [Self] {
        &ALL
    }

    pub(crate) fn find(name: &str) -> Option<&'static Self> {
        ALL.iter().find(|tool| tool.name() == name)
    }

    pub(crate) fn name(&self) -> &str {
        self.0["name"].as_str().expect("a test reads the list")
    }

    pub(crate) fn schema(&self) -> &Value {
        &self.0["inputSchema"]
    }

    pub(crate) fn definition(&self) -> &Value {
        &self.0
    }

    /// Its name and what it does to the project, for the list over HTTP.
    pub(crate) fn summary(&self) -> Value {
        let mut summary = Map::from_iter([("name".to_owned(), self.0["name"].clone())]);
        summary.extend(
            self.0["annotations"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(name, value)| (name.clone(), value.clone())),
        );
        Value::Object(summary)
    }

    pub(crate) const BODY_LIMIT: usize = 1024 * 1024;

    /// Surfaces are large, so `verify` takes more over HTTP.
    pub(crate) fn body_limit(&self) -> usize {
        if self.name() == "verify" { 16 * Self::BODY_LIMIT } else { Self::BODY_LIMIT }
    }
}

/// The tools for an agent: all, or those that `CODEMAP_MCP_TOOLS` names.
pub(crate) fn chosen() -> Vec<&'static Tool> {
    let named = env::var("CODEMAP_MCP_TOOLS").unwrap_or_default();
    let names: Vec<&str> = named.split(',').map(js::trim).filter(|name| !name.is_empty()).collect();
    if js::trim(&named).is_empty() {
        return Tool::all().iter().collect();
    }
    let chosen: Vec<&Tool> =
        Tool::all().iter().filter(|tool| names.contains(&tool.name())).collect();
    for name in names.iter().filter(|name| Tool::find(name).is_none()) {
        let reason = removed_message(name).unwrap_or_else(|| format!("unknown tool \"{name}\"."));
        log(format!("codemap mcp: ignoring CODEMAP_MCP_TOOLS entry: {reason}"));
    }
    let registered: Vec<&str> = chosen.iter().map(|tool| tool.name()).collect();
    log(format!("codemap mcp: CODEMAP_MCP_TOOLS active — registered: {}", registered.join(", ")));
    chosen
}

pub(crate) fn answer(
    server: &'static Server,
    tool: &Tool,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    match tool.name() {
        "apply" => apply::answer(server, args, call),
        "impact" => impact::answer(server, args, call),
        "query" => query::one(server, args, call),
        "query_batch" => query::batch(server, args, call),
        "query_recipe" => query::recipe(server, args, call),
        name => Err(Failure::new(
            501,
            format!("This version of codemap doesn't have the tool `{name}` yet."),
        )),
    }
}

/// For the tools that answer an agent in words, and a script with data.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    #[default]
    Text,
    Json,
}

/// The arguments in the type that a tool reads. They were checked, so an error
/// here is ours.
fn read<T: serde::de::DeserializeOwned>(args: Value) -> Result<T, Failure> {
    serde_json::from_value(args).map_err(|error| Failure::new(500, error.to_string()))
}
