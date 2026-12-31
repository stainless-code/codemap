//! What went wrong with a query, and what helps.

use codemap_db::rusqlite::{self, Connection};
use codemap_text::did_you_mean;

use crate::sql;

const READ_ONLY: &str = "Ad-hoc SQL is read-only: this statement would write to the index. Use a SELECT, WITH ... SELECT, VALUES, EXPLAIN or a read-only PRAGMA instead.";
const HITS: &str = "`hits` has the places of a text search, for one query only. Add `--text <text>`, or `texts` to the tool `query`. A recipe declares the parameter `text`.";

const REMOVED_TABLES: [(&str, &str); 5] = [
    ("evented_calls", "Codemap no longer guesses calls through event names"),
    ("file_churn_ingest", "the rows of the setting `churn.file` are in `file_churn`"),
    ("jsdoc_tags", "read the tags in `symbols.doc_comment`"),
    (
        "source_fts",
        "the table `hits` has every line with a text: `codemap query --text <text> \"SELECT * FROM hits\"`",
    ),
    (
        "unresolved_calls",
        "use `SELECT * FROM calls WHERE callee_resolution_kind = 'unresolved' AND is_method_call = 0`",
    ),
];
const REMOVED_COLUMNS: [(&str, &str, &str); 1] = [(
    "symbols",
    "type_name",
    r#"`value_type` has the type as JSON: `"Repo"` for `x: Repo`, `["Repo","new"]` for `new Repo()`, `["db",".Repo","new"]` for `new db.Repo()`. For a function it is what the function returns"#,
)];

/// How the rows of a recipe with the id behind it are called in the SQL that
/// compares what it measures.
pub const MEASURE_ALIAS: &str = "measure of ";

/// Rules came to the schema later than its last version.
const RULES: [&str; 2] = ["banned_import_rules", "banned_call_rules"];
const PLACEHOLDERS: &str = "The SQL needs one `?` for each parameter of the recipe, in the same order, also for a parameter that only fills `hits`. For example: `WITH params(text) AS (SELECT ?) SELECT * FROM hits`.";

/// The words of SQLite, and how to give the right number of values.
pub fn message(error: &rusqlite::Error) -> String {
    match error {
        rusqlite::Error::InvalidParameterCount(given, expected) if given > expected => {
            format!("Too many parameter values were provided. {PLACEHOLDERS}")
        }
        rusqlite::Error::InvalidParameterCount(..) => {
            "Too few parameter values were provided".to_owned()
        }
        error => codemap_db::message(error),
    }
}

/// With a hint, if there is one. `is_own` says that a person wrote the query,
/// and not a recipe.
pub fn explain(error: &rusqlite::Error, db: &Connection, query: &str, is_own: bool) -> String {
    let message = message(error);
    let is_write = ["does not return data", "attempt to write a readonly database"]
        .iter()
        .any(|text| message.contains(text));
    if is_own && is_write && sql::first_keyword(query).as_deref() == Some("WITH") {
        return READ_ONLY.to_owned();
    }
    if let Some(problem) = unknown_measure(&message) {
        return problem;
    }
    let hint = if let Some(table) = message.strip_prefix("no such table: ") {
        about_table(table, db)
    } else if let Some(column) = message.strip_prefix("no such column: ") {
        about_column(column, db, query)
    } else {
        return message;
    };
    match hint {
        Ok(Hint::Instead(text)) => text.to_owned(),
        Ok(Hint::Add(text)) => format!("{message}.{text}"),
        Err(_) => message,
    }
}

/// A person wrote the column into the head of the recipe, not into the SQL.
fn unknown_measure(message: &str) -> Option<String> {
    let name = message.strip_prefix("no such column: ")?.strip_prefix(MEASURE_ALIAS)?;
    let (recipe, column) = name.rsplit_once('.')?;
    Some(format!("Recipe \"{recipe}\" has no column \"{column}\", but its `measure:` names it."))
}

enum Hint {
    Instead(&'static str),
    Add(String),
}

fn about_table(name: &str, db: &Connection) -> rusqlite::Result<Hint> {
    let own = name.rsplit('.').next().unwrap_or(name).to_lowercase();
    if matches!(&*name.to_lowercase(), "hits" | "temp.hits") {
        return Ok(Hint::Instead(HITS));
    }
    if let Some((_, instead)) = REMOVED_TABLES.iter().find(|(removed, _)| *removed == own) {
        return Ok(Hint::Add(format!(" This table was removed: {instead}.")));
    }
    if RULES.contains(&&*own) {
        let rebuild = " Run `codemap` to rebuild the index, then re-run your query.";
        return Ok(Hint::Add(rebuild.to_owned()));
    }
    let tables = tables(db)?;
    let near = did_you_mean(name, &tables.iter().map(String::as_str).collect::<Vec<_>>());
    Ok(Hint::Add(format!("{near} Use `codemap schema` to list tables.")))
}

fn about_column(name: &str, db: &Connection, query: &str) -> rusqlite::Result<Hint> {
    let column = name.rsplit('.').next().unwrap_or(name);
    let sources = sql::sources(query);
    let removed = REMOVED_COLUMNS.iter().find(|(table, removed, _)| {
        sources.iter().any(|source| source.table == *table) && column.eq_ignore_ascii_case(removed)
    });
    if let Some((_, _, instead)) = removed {
        return Ok(Hint::Add(format!(" This column was removed: {instead}.")));
    }
    if column.eq_ignore_ascii_case("file_path") && asks_for_stored_rows(query) {
        let instead = " `main.calls` and `main.references` have the number of the file. Leave out `main.` for its path.";
        return Ok(Hint::Add(instead.to_owned()));
    }
    let mut columns: Vec<String> = Vec::new();
    for table in tables(db)?.iter().filter(|table| {
        let table = table.to_lowercase();
        sources.iter().any(|source| source.table == table)
    }) {
        let mut names = db.prepare("SELECT name FROM pragma_table_info(?)")?;
        for name in names.query_map([table], |row| row.get(0))? {
            let name = name?;
            if !columns.contains(&name) {
                columns.push(name);
            }
        }
    }
    let near = did_you_mean(column, &columns.iter().map(String::as_str).collect::<Vec<_>>());
    Ok(Hint::Add(format!("{near} Use `codemap schema` to list columns.")))
}

/// The views with the paths are only in front of names without a schema.
fn asks_for_stored_rows(query: &str) -> bool {
    sql::tokens(query).windows(3).any(|part| {
        let name = part[2].trim_matches(['"', '`', '[', ']']);
        part[0].eq_ignore_ascii_case("main")
            && part[1] == "."
            && ["calls", "references"].iter().any(|table| name.eq_ignore_ascii_case(table))
    })
}

fn tables(db: &Connection) -> rusqlite::Result<Vec<String>> {
    db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table', 'view')")?
        .query_map([], |row| row.get(0))?
        .collect()
}
