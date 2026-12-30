//! `codemap query "<SQL>"`: SQL on the index, which it can only read.

use std::process::ExitCode;

use codemap_answers::{Rows, errors, sql};
use codemap_index::Need;
use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_text::js;

use crate::Project;
use crate::args::refusal;
use crate::open::open_index;
use crate::output::{self, print};

const USAGE: &str = r#"Usage: codemap query [--json] "<SQL>"

Read-only SQL on the index. This version doesn't have recipes yet.

  --json          Print a JSON array of the rows
  --help, -h      Show this help
"#;
const HOW: &str = r#"Usage: codemap query [--json | --format <fmt>] [--summary] [--changed-since <ref>] [--group-by <mode>] "<SQL>" | codemap query [...] --recipe <id> | codemap query --print-sql <id>
Run codemap query --help for more."#;

const HOW_WITH_BASELINES: &str = r#"Usage: codemap query [--json | --format <fmt>] [--summary] [--changed-since <ref>] [--group-by <mode>] [--save-baseline[=<name>] | --baseline[=<name>]] "<SQL>" | codemap query [...] --recipe <id> | codemap query --print-sql <id> | codemap query --baselines | codemap query --drop-baseline <name>"#;

/// Options of the TypeScript version that aren't here yet.
const LATER: [&str; 25] = [
    "--text",
    "--in",
    "--regex",
    "-i",
    "-w",
    "--with-row-keys",
    "--ephemeral",
    "--ci",
    "--badge-style",
    "--summary",
    "--changed-since",
    "--base",
    "--position",
    "--group-by",
    "--surface",
    "--save-baseline",
    "--baseline",
    "--baselines",
    "--drop-baseline",
    "--recipe",
    "-r",
    "--params",
    "--print-sql",
    "--print-plan",
    "--format",
];

struct Request {
    sql: String,
    is_json: bool,
    /// `--no-auto-index`
    no_update: bool,
}

pub(crate) fn run(project: &Project) -> ExitCode {
    let rest = &project.args.rest[1..];
    let is_json = wants_json(rest);
    let answer = match read_request(rest) {
        Ok(None) => {
            print(USAGE);
            return ExitCode::SUCCESS;
        }
        Ok(Some(request)) => answer(project, &request),
        Err(refusal) => Err(refusal),
    };
    match answer {
        Ok(text) => {
            print(text);
            ExitCode::SUCCESS
        }
        Err(refusal) => output::fail(refusal, is_json),
    }
}

fn wants_json(rest: &[String]) -> bool {
    let mut format = None;
    for (index, arg) in rest.iter().enumerate() {
        if arg == "--format" {
            format = rest.get(index + 1).map(String::as_str);
        } else if let Some(value) = arg.strip_prefix("--format=") {
            format = Some(value);
        }
    }
    format.map_or_else(|| rest.iter().any(|arg| arg == "--json"), |format| format == "json")
}

/// Nothing if someone asks for help.
fn read_request(rest: &[String]) -> Result<Option<Request>, Refusal> {
    if rest.is_empty() {
        return Err(refusal(&format!("missing SQL or recipe. {HOW}")));
    }
    let mut request = Request { sql: String::new(), is_json: false, no_update: false };
    let mut texts = Vec::new();
    let mut left = rest.iter();
    while let Some(arg) = left.next() {
        match &**arg {
            "--" => {
                texts.extend(left);
                break;
            }
            "--help" | "-h" => return Ok(None),
            "--json" | "--format=json" => request.is_json = true,
            "--format=text" => request.is_json = false,
            "--format" => match left.next().map(String::as_str) {
                Some("json") => request.is_json = true,
                Some("text") => request.is_json = false,
                _ => return Err(not_yet(arg)),
            },
            "--no-auto-index" => request.no_update = true,
            arg if arg.starts_with('-') && !is_sql_after_comment(arg) => {
                let name = arg.split('=').next().unwrap_or(arg);
                return Err(if LATER.contains(&name) { not_yet(name) } else { unknown(arg) });
            }
            _ => texts.push(arg),
        }
    }
    if let Some(second) = texts.get(1) {
        return Err(refusal(&format!(
            "unexpected argument \"{second}\". Put the whole SQL in quotes: codemap query \"<SQL>\"."
        )));
    }
    request.sql = texts.first().map_or_else(String::new, |sql| js::trim(sql).to_owned());
    if request.sql.is_empty() {
        return Err(refusal(&format!("missing SQL or recipe. {HOW_WITH_BASELINES}")));
    }
    Ok(Some(request))
}

/// A query may start with a comment, which looks like an option.
fn is_sql_after_comment(arg: &str) -> bool {
    arg.starts_with("--") && arg.contains('\n')
}

fn unknown(option: &str) -> Refusal {
    let hint = if option.contains(js::is_space) {
        "To pass it as SQL: codemap query -- \"<SQL>\". The SQL after a \"--\" comment starts on a new line."
    } else {
        "Run codemap query --help for usage."
    };
    refusal(&format!("unknown option \"{option}\". {hint}"))
}

fn not_yet(option: &str) -> Refusal {
    refusal(&format!("this version doesn't have {option} yet. Run codemap query --help for usage."))
}

fn answer(project: &Project, request: &Request) -> Result<String, Refusal> {
    let config = project.config(&Overrides::default())?;
    let sql = &request.sql;
    let need =
        Need { reader: "This query", churn: sql::reads_churn(sql), no_update: request.no_update };
    let db = open_index(&config, &need)?;
    let rows = sql::check(sql).and_then(|()| {
        Rows::read(&db, sql, &[]).map_err(|error| errors::explain(&error, &db, sql, true))
    });
    match rows {
        Ok(rows) if request.is_json => Ok(rows.to_json()),
        Ok(rows) => Ok(rows.to_table(output::has_colors())),
        Err(reason) if request.is_json => Err(Refusal(reason)),
        Err(reason) => Err(Refusal(format!("Query error: {reason}"))),
    }
}
