//! What a server can be asked, in the words that agents read.

mod apply;
mod arguments;
mod changes;
mod context;
mod coverage;
mod elsewhere;
mod gate;
mod graph;
mod moving;
mod query;
mod rows;
mod search;
mod show;
mod verify;

use std::env;
use std::sync::LazyLock;

pub(crate) use arguments::{Issues, check};
use codemap_db::rusqlite::Connection;
use codemap_index::Freshness;
use codemap_project::Refusal;
use codemap_text::{js, removed_message};
pub(crate) use elsewhere::named_paths;
pub use query::read_batch;
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value, json};

use crate::answer::{Answer, Failure};
use crate::checkout::{Call, Checkout};
use crate::index::Open;
use crate::log;
use crate::worktrees::ROOT;

/// The answer to `tools/list`. Written by `src/serve-cases.test.ts`, as long as
/// the TypeScript version decides.
const TOOLS: &str = include_str!("tools.json");

/// Those that the TypeScript version doesn't have.
const OWN_TOOLS: &str = include_str!("own-tools.json");

const ABOUT_ROOT: &str = "Full path of another git worktree to answer for.";

static ALL: LazyLock<Vec<Tool>> = LazyLock::new(|| {
    let read = |list| {
        let Ok(Value::Object(mut list)) = serde_json::from_str(list) else {
            unreachable!("a test reads the list")
        };
        let Some(Value::Array(tools)) = list.shift_remove("tools") else {
            unreachable!("a test reads the list")
        };
        tools.into_iter().map(Tool::with_root)
    };
    read(TOOLS).chain(read(OWN_TOOLS)).collect()
});

/// A tool as MCP lists it.
#[derive(Debug)]
pub(crate) struct Tool(Value);

impl Tool {
    /// The TypeScript version answers for one folder only.
    fn with_root(mut tool: Value) -> Self {
        tool["inputSchema"]["properties"][ROOT] =
            json!({ "type": "string", "minLength": 1, "description": ABOUT_ROOT });
        Self(tool)
    }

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

    /// Whether it compares the project with another commit.
    pub(crate) fn is_about_a_change(&self, args: &Value) -> bool {
        match self.name() {
            "changes" => true,
            "gate" | "query_recipe" => args.get("base").is_some(),
            _ => false,
        }
    }

    /// Whether it changes files of the project, or what somebody has saved in the
    /// index.
    pub(crate) fn writes(&self) -> bool {
        self.0["annotations"]["readOnlyHint"] != true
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
    checkout: &Checkout,
    tool: &Tool,
    args: Value,
    call: &Call,
) -> Result<Answer, Failure> {
    elsewhere::refuse(&call.config, &args)?;
    match tool.name() {
        "affected" => graph::answer_affected(checkout, args, call),
        "apply" => apply::answer(checkout, args, call),
        "changes" => changes::answer(checkout, args, call),
        "context" => context::answer(checkout, args, call),
        "decision_surface" => rows::decision_surface(checkout, args, call),
        "drop_baseline" => rows::drop(checkout, args, call),
        "explore" => graph::answer_explore(checkout, args, call),
        "gate" => gate::answer(checkout, args, call),
        "impact" => graph::answer_impact(checkout, args, call),
        "ingest_coverage" => coverage::answer(checkout, args, call),
        "list_baselines" => rows::list(checkout, call),
        "move" => moving::answer(checkout, args, call),
        "query" => query::one(checkout, args, call),
        "query_batch" => query::batch(checkout, args, call),
        "query_recipe" => query::recipe(checkout, args, call),
        "save_baseline" => rows::save(checkout, args, call),
        "search" => search::answer(args, call),
        "show" => show::answer(checkout, args, call),
        "trace" => graph::answer_trace(checkout, args, call),
        "verify" => verify::answer(checkout, args, call),
        name => Err(Failure::new(500, format!("nothing answers the tool `{name}`."))),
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

/// What an answer says about its index, for functions that open it themselves.
#[derive(Default)]
struct Opened {
    freshness: Option<(Freshness, bool)>,
    failure: Option<Failure>,
}

impl Opened {
    fn take(&mut self, opened: Result<Open, Failure>) -> Result<Connection, Refusal> {
        match opened {
            Ok(Open { db, freshness, has_news, .. }) => {
                self.freshness = Some((freshness, has_news));
                Ok(db)
            }
            Err(failure) => {
                let refusal = Refusal(failure.message.clone());
                self.failure = Some(failure);
                Err(refusal)
            }
        }
    }

    /// The failure to open the index is why nothing was found.
    fn found<T>(&mut self, found: Result<T, impl Into<Failure>>) -> Result<T, Failure> {
        found.map_err(|problem| self.failure.take().unwrap_or_else(|| problem.into()))
    }

    fn describe(self, answer: Answer) -> Answer {
        match self.freshness {
            Some((freshness, has_news)) => {
                Answer { freshness: Some(freshness), has_news, ..answer }
            }
            None => answer,
        }
    }
}

/// JavaScript counts further than this, but no answer has that many steps.
fn whole_number<'de, D: Deserializer<'de>>(value: D) -> Result<Option<u32>, D::Error> {
    let number: Option<u64> = Option::deserialize(value)?;
    Ok(number.map(|number| u32::try_from(number).unwrap_or(u32::MAX)))
}

/// The arguments in the type that a tool reads. They were checked, so an error
/// here is ours.
fn read<T: serde::de::DeserializeOwned>(args: Value) -> Result<T, Failure> {
    serde_json::from_value(args).map_err(|error| Failure::new(500, error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One tool that a client doesn't take can cost it all tools of a checkout, and
    /// each client pays for the whole list in every conversation.
    #[test]
    fn every_client_takes_every_tool() {
        let mut size = 0;
        for tool in Tool::all() {
            let (name, schema) = (tool.name(), tool.schema());
            assert_eq!(schema["type"], "object", "{name}");
            for union in ["anyOf", "oneOf", "allOf", "not", "enum"] {
                assert!(schema.get(union).is_none(), "{name}: {union}");
            }
            assert!(name.len() <= 40, "{name}");
            assert!(name.chars().all(|c| c.is_ascii_lowercase() || c == '_'), "{name}");
            size += tool.definition().to_string().len();
        }
        assert!(size < 32 * 1024, "{size}");
    }
}
