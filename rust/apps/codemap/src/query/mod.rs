//! `codemap query "<SQL>"`: SQL on the index, which it can only read.

mod errors;
mod rows;
mod sql;
mod table;

use std::process::ExitCode;

use codemap_db::rusqlite::{self, Connection, Statement};
use codemap_index::{Freshness, Line, Need, Opened, open_current};
use codemap_project::Refusal;
use codemap_project::config::Overrides;
use codemap_text::js;

use crate::Project;
use crate::args::refusal;
use crate::output::{note, print};
use rows::Rows;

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
            return ExitCode::SUCCESS;
        }
        Err(refusal) if is_json => print(serde_json::json!({ "error": refusal.0 })),
        Err(refusal) => note(refusal),
    }
    ExitCode::FAILURE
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
    let need = Need {
        reader: "This query",
        churn: sql::reads_churn(sql),
        no_update: request.no_update || !config.auto_index,
    };
    let Opened { db, freshness } = open_current(&config, &need, &mut |line| {
        if let Line::Note(line) = line {
            note(line);
        }
    })
    .map_err(|problem| Refusal(problem.to_string()))?;
    db.execute_batch("PRAGMA query_only = 1").map_err(|error| Refusal(error.to_string()))?;
    freshness.iter().flat_map(Freshness::notes).for_each(note);
    let rows = sql::check(sql)
        .map_err(Refusal)
        .and_then(|()| read(&db, sql).map_err(|error| Refusal(errors::explain(&error, &db, sql))));
    match rows {
        Ok(rows) if request.is_json => Ok(rows.to_json()),
        Ok(rows) => Ok(rows.to_table()),
        Err(refusal) if request.is_json => Err(refusal),
        Err(refusal) => Err(Refusal(format!("Query error: {refusal}"))),
    }
}

fn read(db: &Connection, sql: &str) -> rusqlite::Result<Rows> {
    let mut statement: Statement = db.prepare(sql)?;
    if statement.column_count() == 0 {
        let reason = "This statement does not return data. Use run() instead".to_owned();
        return Err(rusqlite::Error::ToSqlConversionFailure(reason.into()));
    }
    Rows::read(&mut statement)
}
