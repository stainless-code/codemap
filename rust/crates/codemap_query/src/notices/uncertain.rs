//! What a list of unused things leaves out, because something may use it.

use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection, params_from_iter};
use codemap_text::js;
use indexmap::IndexMap;
use schemars::JsonSchema;
use serde::Serialize;

use super::has_rows;
use crate::Question;
use crate::tables::is_there;

/// Lists everything that isn't certainly unused, too.
const SWITCH: &str = "include_uncertain";
/// How `params` have it on the command line.
const SHOW_WITH: &str = "include_uncertain=1";

/// How many things a list doesn't have, because something may use them.
#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
pub struct LeftOut {
    /// How many there are.
    count: usize,
    /// How many for each value of `why`, the most first.
    why: IndexMap<String, usize>,
    /// The parameter that lists them too.
    show_with: &'static str,
}

/// What the values of `why` say behind a number.
const REASONS: [(&str, &str); 16] = [
    ("called_by_test_tool", "that the test tool calls by itself"),
    ("called_from_outside", "that something outside of the code calls or may call"),
    ("called_on_unknown_object", "that an object may have of which nobody knows the class"),
    ("does_something_itself", "that nobody imports, and that do something when they run"),
    ("has_decorator", "that a decorator gets and may keep"),
    ("import_leads_nowhere", "that an import asks for whose file isn't there"),
    ("loaded_by_computed_name", "in files that code loads by a computed name"),
    ("member", "that are members, whose uses codemap doesn't follow"),
    ("named_by_computed_name", "that code may ask for by a computed name"),
    ("named_in_text", "that a string or a config names"),
    ("not_followed", "in a language whose names codemap doesn't follow"),
    ("passed_on", "that a file passes on to nobody"),
    ("registered_by_base", "that their base class may register"),
    ("runs_when_loaded", "whose code runs when it's loaded"),
    ("same_name_in_folder", "that most files of a folder have, so code may ask each for it"),
    ("syntax_error", "in a file with a syntax error"),
];

impl LeftOut {
    /// For people. Programs get the numbers.
    pub fn in_words(&self) -> String {
        let shown = self.why.iter().map(|(why, count)| {
            let known = REASONS.iter().find(|(reason, _)| reason == why);
            let reason = known.map_or(&**why, |(_, words)| words);
            format!("{} {reason}", js::with_commas(*count))
        });
        let shown: Vec<String> = shown.collect();
        format!(
            "Left out, because something may use them: {}. `{}` lists them.",
            shown.join(", "),
            self.show_with
        )
    }
}

/// An import by a name that only the running program knows can load what a list
/// calls unused.
pub(super) fn open_loads(question: &Question, db: &Connection) -> rusqlite::Result<Option<String>> {
    if question.value(SWITCH).is_none() || !is_there(db, "computed_names")? {
        return Ok(None);
    }
    let (count, first): (usize, Option<String>) = db.query_row(
        "SELECT count(*), (
           SELECT file_path || ':' || line_start FROM temp.computed_names
           WHERE pattern IS NULL ORDER BY file_path, line_start LIMIT 1
         ) FROM temp.computed_names WHERE pattern IS NULL",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(first.map(|first| {
        let places = match count {
            1 => "One place loads".to_owned(),
            _ => format!("{} places load", js::with_commas(count)),
        };
        format!(
            "{places} a Python module by a name that only the running program knows, the first one is {first}. What they load can be in this list."
        )
    }))
}

pub(super) fn left_out(question: &Question, db: &Connection) -> rusqlite::Result<Option<LeftOut>> {
    let is_off = question.value(SWITCH) == Some(&Value::Integer(0));
    if !is_off || !has_rows(db, "SELECT 1 FROM other_language_files")? {
        return Ok(None);
    }
    let params = question.recipe.map_or(&[][..], |recipe| recipe.params());
    let all = params.iter().zip(question.values).map(|(param, value)| match &*param.name {
        SWITCH => Value::Integer(1),
        "row_limit" => Value::Integer(-1),
        _ => value.clone(),
    });
    let sql = question.sql.trim_ascii_end().trim_end_matches(';');
    let mut statement = db.prepare(&format!(
        "SELECT why, count(*) FROM ({sql}) WHERE used <> 'no' GROUP BY why ORDER BY 2 DESC, 1"
    ))?;
    let why: IndexMap<String, usize> = statement
        .query_map(params_from_iter(all), |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let count = why.values().sum();
    Ok((count > 0).then_some(LeftOut { count, why, show_with: SHOW_WITH }))
}
