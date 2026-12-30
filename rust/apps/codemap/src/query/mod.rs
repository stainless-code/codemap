//! `codemap query "<SQL>"`: SQL on the index, which it can only read.

mod errors;
mod rows;
mod sql;
mod table;

use std::process::ExitCode;

use codemap_db::rusqlite::{self, Connection, Statement};
use codemap_project::config::Overrides;
use codemap_project::{Config, Refusal, git};
use codemap_text::js;

use crate::Project;
use crate::args::refusal;
use crate::output::{note, print};
use rows::Rows;

const ABSENT: &str = "There is no index. Run `codemap --full`.";
const OUTDATED: &str = "The index is from an older build. Run `codemap --full`.";
const UNFINISHED: &str =
    "The index is not complete, because its first run did not finish. Run `codemap --full`.";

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
    let mut request = Request { sql: String::new(), is_json: false };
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
            // It can't do anything else so far.
            "--no-auto-index" => {}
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
    let db = open(&config)?;
    let sql = &request.sql;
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

/// An index that is complete. One that is behind gets a note.
fn open(config: &Config) -> Result<Connection, Refusal> {
    if !config.database.exists() {
        return Err(Refusal(ABSENT.to_owned()));
    }
    let look = || {
        let db = codemap_db::open_read_only(&config.database)?;
        db.execute_batch("PRAGMA query_only = 1")?;
        let state = if codemap_db::is_outdated(&db)? {
            Err(OUTDATED)
        } else if !db.table_exists(None, "files")? {
            Err(ABSENT)
        } else if codemap_db::meta(&db, "index_coverage")?.is_none() {
            Err(UNFINISHED)
        } else {
            Ok(codemap_db::meta(&db, "last_indexed_commit")?)
        };
        rusqlite::Result::Ok((db, state))
    };
    let (db, state) = look().map_err(|error| {
        let detail = errors::message(&error);
        Refusal(format!(
            "This query could not read the index ({}): {detail}. A locked or damaged index cannot answer a whole-index read — retry once it is free, or rebuild it with `codemap --full`.",
            config.database.display()
        ))
    })?;
    let indexed = state.map_err(|problem| Refusal(problem.to_owned()))?;
    if let Some(warning) = behind(indexed.as_deref(), &git::head(&config.root)) {
        note(warning);
    }
    Ok(db)
}

fn behind(indexed: Option<&str>, head: &str) -> Option<String> {
    let short = |commit: &str| commit.chars().take(7).collect::<String>();
    match indexed {
        None => Some("No indexed commit recorded; run `codemap` to build the index.".to_owned()),
        Some(indexed) if !head.is_empty() && indexed != head => Some(format!(
            "Index was built at {} but HEAD is {}; run `codemap` to catch up.",
            short(indexed),
            short(head)
        )),
        Some(_) => None,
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
