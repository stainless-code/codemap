//! `codemap query batch`: several statements for one index.

use std::fs;
use std::io::{self, Read};
use std::process::ExitCode;

use codemap_index::Need;
use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_query::GroupBy;
use codemap_text::js;
use serde_json::{Map, Value, json};

use crate::Project;
use crate::open::open_index;
use crate::output::{fail, note, print};

const USAGE: &str = "Usage: codemap query batch [--stdin | --file <path>] [--summary | --no-summary] [--changed-since <ref>] [--group-by owner|directory|package] [--compact]

Run N read-only SQL statements in one bootstrap. Same payload as the MCP
`query_batch` tool / HTTP `POST /tool/query_batch`.

Input (required — pick one):
  --stdin               JSON from stdin.
  --file <path>         JSON file.

JSON shapes (both accepted):
  { \"statements\": [ \"SELECT …\", { \"sql\": \"…\", \"summary\": true }, … ],
    \"summary\"?: bool, \"changed_since\"?: string, \"group_by\"?: string }
  [ \"SELECT …\", … ]     — batch-wide flags apply from CLI options.

Flags:
  --no-auto-index       Query the existing index without building or refreshing it.
  --summary             Batch-wide summary default for bare string items.
  --no-summary          Batch-wide summary off for bare string items.
  --changed-since <ref> Batch-wide changed_since default.
  --group-by <mode>     Batch-wide group_by (owner | directory | package).
  --compact             Minify JSON output.
  --help, -h            Show this help.

Examples:
  echo '{\"statements\":[\"SELECT 1\"]}' | codemap query batch --stdin
  codemap query batch --file queries.json --summary --compact
";

/// Where the statements are.
enum Input {
    Stdin,
    File(String),
}

struct Request {
    input: Input,
    /// `summary`, `changed_since` and `group_by`, if the input doesn't say them.
    defaults: Map<String, Value>,
    auto_index: bool,
    is_compact: bool,
}

/// `rest` is what follows `query batch`.
pub(super) fn run(project: &Project, rest: &[String]) -> ExitCode {
    let request = match read(rest) {
        Ok(Some(request)) => request,
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Err(refusal) => return fail(refusal, true),
    };
    match answer(project, request) {
        Ok(()) => ExitCode::SUCCESS,
        Err(refusal) => fail(refusal, true),
    }
}

fn refusal(reason: &str) -> Refusal {
    Refusal(format!("codemap query batch: {reason}"))
}

fn read(rest: &[String]) -> Result<Option<Request>, Refusal> {
    let mut defaults = Map::new();
    let (mut from_stdin, mut file) = (false, None);
    let (mut auto_index, mut is_compact) = (true, false);
    let mut args = rest.iter();
    while let Some(arg) = args.next() {
        let value = args.as_slice().first();
        let given = value.filter(|value| !value.starts_with("--"));
        match &**arg {
            "--help" | "-h" => return Ok(None),
            "--stdin" => from_stdin = true,
            "--no-auto-index" => auto_index = false,
            "--summary" => drop(defaults.insert("summary".to_owned(), true.into())),
            "--no-summary" => drop(defaults.insert("summary".to_owned(), false.into())),
            "--compact" => is_compact = true,
            "--file" => {
                let path = given.ok_or_else(|| refusal("\"--file\" requires a path."))?;
                file = Some(path.clone());
                args.next();
            }
            "--changed-since" => {
                let since =
                    given.ok_or_else(|| refusal("\"--changed-since\" requires a git ref."))?;
                defaults.insert("changed_since".to_owned(), json!(since));
                args.next();
            }
            "--group-by" => {
                let by = value.map(|value| json!(value));
                let by = by.filter(|by| serde_json::from_value::<GroupBy>(by.clone()).is_ok());
                let by = by.ok_or_else(|| {
                    refusal("\"--group-by\" must be one of: owner, directory, package.")
                })?;
                defaults.insert("group_by".to_owned(), by);
                args.next();
            }
            _ => {
                return Err(refusal(&format!(
                    "unknown option \"{arg}\". Run codemap query batch --help for usage."
                )));
            }
        }
    }
    let input = match (from_stdin, file) {
        (true, None) => Input::Stdin,
        (false, Some(path)) => Input::File(path),
        (true, Some(_)) => return Err(refusal("--stdin and --file are mutually exclusive.")),
        (false, None) => {
            return Err(refusal(
                "pass --stdin or --file. Run codemap query batch --help for usage.",
            ));
        }
    };
    Ok(Some(Request { input, defaults, auto_index, is_compact }))
}

fn answer(project: &Project, request: Request) -> Result<(), Refusal> {
    let Request { input, defaults, auto_index, is_compact } = request;
    let text = match &input {
        Input::Stdin => {
            let mut text = String::new();
            io::stdin()
                .read_to_string(&mut text)
                .map_err(|error| refusal(&format!("stdin can't be read: {error}.")))?;
            if js::trim(&text).is_empty() {
                return Err(refusal("stdin was empty."));
            }
            text
        }
        Input::File(path) => fs::read_to_string(path)
            .map_err(|error| refusal(&format!("{path} can't be read: {error}.")))?,
    };
    let given: Value = serde_json::from_str(&text)
        .map_err(|error| refusal(&format!("the input isn't valid JSON: {error}.")))?;
    let mut args = match given {
        Value::Array(statements) => Map::from_iter([("statements".to_owned(), statements.into())]),
        Value::Object(args) => args,
        _ => return Err(refusal("input must be a JSON object or statements array.")),
    };
    for (name, value) in defaults {
        args.entry(name).or_insert(value);
    }
    let batch = codemap_serve::read_batch(args.into())
        .map_err(|reason| refusal(&format!("invalid input — {reason}")))?;

    let config = project.config(&Overrides::default())?;
    let need = Need { reader: "This query", churn: batch.reads_churn(), no_update: !auto_index };
    let db = open_index(&config, &need)?;
    let answers = batch.answer(&db, &config, None);
    let text = format!("[{}]", answers.texts.join(","));
    print(if is_compact { text } else { pretty(&text) });
    answers.messages.iter().for_each(note);
    Ok(())
}

fn pretty(json: &str) -> String {
    js::stringify_pretty(&serde_json::from_str::<Value>(json).expect("an answer is JSON"))
}
