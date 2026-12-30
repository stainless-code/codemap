//! `codemap context`: an overview of the project and its index, as JSON.

use std::process::ExitCode;

use codemap_index::{Freshness, Line, Need, Opened, open_current};
use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_recipes::Catalog;
use codemap_search::context::{Request, Setting, answer};
use codemap_text::js;

use crate::output::{fail, note, print};
use crate::{Project, VERSION};

const USAGE: &str = r#"Usage: codemap context [--compact] [--for "<intent>"] [--include-snippets] [--no-codebase-map]

Print an overview of the project and its index as JSON: project metadata, a
sample of markers, session-start shortcuts (start_here, with the top files by
fan-in), map_id / codebase_map routing card, and the recipe catalog (bundled +
project-local). Designed for agents and editors that want a single-command
"give me everything cheap".

Flags:
  --compact          Drop sample_markers, start_here, map_id, and
                     codebase_map; emit JSON without pretty-print (smaller).
  --for "<intent>"   Pre-classify a free-text intent (refactor, debug, test,
                     feature, explore) and recommend recipes that match.
  --include-snippets One-line export previews on hub leaders (ignored when
                     --compact). Same as MCP `context` `include_snippets`.
  --no-codebase-map  Omit map_id and codebase_map (start_here still included).
  --help, -h         Show this help.

Examples:
  codemap context
  codemap context --compact
  codemap context --no-codebase-map
  codemap context --for "refactor the auth module"
  codemap context --include-snippets
"#;

pub(crate) fn run(project: &Project) -> ExitCode {
    let request = match read(&project.args.rest[1..]) {
        Ok(Some(request)) => request,
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Err(refusal) => return fail(refusal, true),
    };
    match give(project, &request) {
        Ok(text) => {
            print(text);
            ExitCode::SUCCESS
        }
        Err(refusal) => fail(refusal, true),
    }
}

/// Nothing if someone asks for help.
fn read(rest: &[String]) -> Result<Option<Request>, Refusal> {
    let mut request = Request { has_map: true, ..Request::default() };
    let mut left = rest.iter();
    while let Some(arg) = left.next() {
        match &**arg {
            "--help" | "-h" => return Ok(None),
            "--compact" => request.is_compact = true,
            "--no-codebase-map" => request.has_map = false,
            "--include-snippets" => request.has_snippets = true,
            "--for" => {
                let intent = left.next().filter(|intent| !intent.starts_with("--"));
                let intent = intent.map(|intent| js::trim(intent)).filter(|text| !text.is_empty());
                let Some(intent) = intent else {
                    let reason = r#"codemap: "--for" requires an intent string in quotes."#;
                    return Err(Refusal(reason.to_owned()));
                };
                request.intent = Some(intent.to_owned());
            }
            arg => {
                return Err(Refusal(format!(
                    "codemap context: unknown option \"{arg}\". Run codemap context --help for usage."
                )));
            }
        }
    }
    Ok(Some(request))
}

fn give(project: &Project, request: &Request) -> Result<String, Refusal> {
    let config = project.config(&Overrides::default())?;
    // It counts the rows of `file_churn`.
    let need = Need { reader: "codemap context", churn: true, no_update: false };
    let Opened { db, freshness } = open_current(&config, &need, &mut |line| {
        if let Line::Note(line) = line {
            note(line);
        }
    })
    .map_err(|problem| Refusal(problem.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    let catalog = Catalog::load(&project.state_dir());
    let setting = Setting { config: &config, version: VERSION, recipes: &catalog.all(), freshness };
    let answer = answer(&db, setting, request)
        .map_err(|error| Refusal(codemap_answers::errors::message(&error)))?;
    let text = if request.is_compact {
        serde_json::to_string(&answer)
    } else {
        serde_json::to_string_pretty(&answer)
    };
    Ok(text.expect("all keys are texts"))
}
