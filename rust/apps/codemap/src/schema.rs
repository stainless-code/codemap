//! `codemap schema`

use std::process::ExitCode;

use codemap_answers::errors;
use codemap_index::Need;
use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_query::{TableDefinition, read_schema};
use codemap_text::js;

use crate::Project;
use crate::open::open_index;
use crate::output::{fail, print};

const HELP: &str = "Usage: codemap schema [--compact]

Tables of the index, with the SQL that creates them. Same JSON as MCP resource
`codemap://schema` / HTTP `GET /resources/...`.

Flags:
  --compact             Minify JSON (default: pretty-printed).
  --help, -h            Show this help.

Examples:
  codemap schema
  codemap schema --compact | jq '.[].name'
";

pub(crate) fn run(project: &Project) -> ExitCode {
    let mut is_compact = false;
    for arg in &project.args.rest[1..] {
        match &**arg {
            "--help" | "-h" => {
                print(HELP);
                return ExitCode::SUCCESS;
            }
            "--compact" => is_compact = true,
            arg => {
                let reason = format!(
                    "codemap schema: unknown option \"{arg}\". Run codemap schema --help for usage."
                );
                return fail(reason, true);
            }
        }
    }
    match answer(project) {
        Ok(schema) if is_compact => print(js::stringify(&schema)),
        Ok(schema) => print(js::stringify_pretty(&schema)),
        Err(refusal) => return fail(refusal, true),
    }
    ExitCode::SUCCESS
}

fn answer(project: &Project) -> Result<Vec<TableDefinition>, Refusal> {
    let config = project.config(&Overrides::default())?;
    let need = Need { reader: "codemap schema", churn: false, no_update: false };
    let db = open_index(&config, &need)?;
    read_schema(&db).map_err(|error| Refusal(errors::message(&error)))
}
