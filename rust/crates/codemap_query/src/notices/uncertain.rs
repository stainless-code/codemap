//! What a list of unused things leaves out, because something may use it.

use codemap_answers::{Rows, sql};
use codemap_db::has_query_table;
use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;
use indexmap::IndexMap;
use schemars::JsonSchema;
use serde::Serialize;

use crate::Question;
use crate::tables::views;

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
    /// How many the list has, with those behind its limit.
    #[serde(skip)]
    certain: usize,
}

/// What the values of `why` say behind a number.
const REASONS: [(&str, &str); 24] = [
    ("called_by_test_tool", "that the test tool calls by itself"),
    ("called_from_outside", "that a public package, a framework or a command offers to others"),
    (
        "called_on_unknown_object",
        "that a call names which leads nowhere, or an object of which nobody knows the class",
    ),
    ("does_something_itself", "that nobody imports, and that do something when they run"),
    ("enum_used_as_whole", "of enums that code uses as a whole, such as `Object.values(State)`"),
    ("file_not_imported", "in files that nobody imports, which `unreached-files` may list"),
    ("handed_on", "whose whole module the code hands on"),
    ("has_decorator", "that a decorator gets and may keep"),
    ("import_leads_nowhere", "that an import asks for whose file isn't there"),
    ("in_file_with_imports_only", "of enums in files of which codemap reads only the imports"),
    ("in_public_package", "that a public package offers to others"),
    ("loaded_by_computed_name", "in files that code loads by a computed name"),
    ("loaded_by_framework", "that a framework offers to all files by name"),
    ("member", "that are members, whose uses codemap doesn't follow"),
    ("named_by_computed_name", "that code may ask for by a computed name"),
    ("named_in_text", "that a string, a config or the documentation names"),
    (
        "not_followed",
        "in a language, or behind a component file, whose names codemap doesn't follow",
    ),
    ("package_without_start", "in packages of which codemap knows no start"),
    ("passed_on", "that a file passes on to nobody"),
    ("registered_by_base", "that their base class may register"),
    ("runs_when_loaded", "whose code runs when it's loaded"),
    ("same_name_in_folder", "that most files of a folder have, so code may ask each for it"),
    ("syntax_error", "in a file with a syntax error"),
    ("test_data", "in folders with test data, which tests read as files"),
];

impl LeftOut {
    /// For people. Programs get the numbers. A short list alone would look like all
    /// there is.
    pub fn in_words(&self) -> String {
        let shown = self.why.iter().map(|(why, count)| {
            let known = REASONS.iter().find(|(reason, _)| reason == why);
            let reason = known.map_or(&**why, |(_, words)| words);
            format!("{} {reason}", js::with_commas(*count))
        });
        let shown: Vec<String> = shown.collect();
        let start = match self.certain {
            0 => format!("None is certainly unused. {}", js::with_commas(self.count)),
            1 => format!("1 is certainly unused. {} more", js::with_commas(self.count)),
            many => format!(
                "{} are certainly unused. {} more",
                js::with_commas(many),
                js::with_commas(self.count)
            ),
        };
        format!(
            "{start} may be used in a way that codemap can't follow: {}. `{}` lists them.",
            shown.join(", "),
            self.show_with
        )
    }
}

/// A load of a name that only the running program knows can lead to what a list
/// calls unused.
pub(super) fn open_loads(question: &Question, db: &Connection) -> rusqlite::Result<Vec<String>> {
    const PYTHON: &str =
        "SELECT file_path, line_start FROM temp.computed_names WHERE pattern IS NULL";
    // Those that `module_object_uses` can follow are in it.
    const SCRIPTS: &str = "
        SELECT file_path, line_start FROM dynamic_imports
        WHERE source_kind = 'expression' AND resolved_path IS NULL
          AND file_path NOT IN (SELECT path FROM files WHERE language = 'python')
          AND (file_path, line_start) NOT IN (
            SELECT file_path, line_start FROM temp.module_object_uses
          )";
    let mut messages = Vec::new();
    if question.value(SWITCH).is_none() {
        return Ok(messages);
    }
    for (read, table, places, what) in [
        ("uncertain_uses", "computed_names", PYTHON, "a Python module by a name"),
        ("module_object_uses", "module_object_uses", SCRIPTS, "a file by a path"),
    ] {
        // An earlier question to the same index can have left the table.
        if !sql::reads(question.sql, read) || !has_query_table(db, table)? {
            continue;
        }
        let sql = format!(
            "SELECT file_path || ':' || line_start FROM ({places}) ORDER BY file_path, line_start"
        );
        let places = super::texts(db, &sql)?;
        let Some(first) = places.first() else { continue };
        let count = match places.len() {
            1 => "One place loads".to_owned(),
            many => format!("{} places load", js::with_commas(many)),
        };
        messages.push(format!(
            "{count} {what} that only the running program knows, the first one is {first}. What they load can be in this list."
        ));
    }
    Ok(messages)
}

/// The rows of a list of unused things with all that is uncertain, unless
/// somebody wants to see that.
pub(crate) fn judged_rows(question: &Question, db: &Connection) -> rusqlite::Result<Option<Rows>> {
    let is_off = question.value(SWITCH) == Some(&Value::Integer(0));
    let Some(recipe) = question.recipe.filter(|recipe| is_off && !recipe.is_own) else {
        return Ok(None);
    };
    if question.rows_sql.is_some() {
        return Ok(None);
    }
    let all =
        recipe.params().iter().zip(question.values).map(|(param, value)| match &*param.name {
            SWITCH => Value::Integer(1),
            "row_limit" => Value::Integer(-1),
            _ => value.clone(),
        });
    views::read(db, question.sql, &all.collect::<Vec<_>>(), None).map(Some)
}

fn column(rows: &Rows, name: &str) -> Option<usize> {
    rows.columns.iter().position(|column| column == name)
}

pub(crate) fn is_certain(rows: &Rows) -> impl Fn(&Vec<Value>) -> bool + use<> {
    let used = column(rows, "used");
    move |row| used.is_none_or(|used| row[used] == Value::Text("no".to_owned()))
}

/// What the recipe gives without the uncertain ones.
pub(crate) fn certain_rows(question: &Question, judged: &Rows) -> Rows {
    let limit = match question.value("row_limit") {
        Some(Value::Integer(limit)) => usize::try_from(*limit).unwrap_or(usize::MAX),
        _ => usize::MAX,
    };
    let is_certain = is_certain(judged);
    let rows = judged.rows.iter().filter(|row| is_certain(row)).take(limit).cloned().collect();
    Rows { columns: judged.columns.clone(), rows }
}

pub(super) fn left_out(judged: &Rows) -> Option<LeftOut> {
    let why = column(judged, "why")?;
    let is_certain = is_certain(judged);
    let mut counts: IndexMap<String, usize> = IndexMap::new();
    for row in judged.rows.iter().filter(|row| !is_certain(row)) {
        if let Value::Text(why) = &row[why] {
            *counts.entry(why.clone()).or_default() += 1;
        }
    }
    counts.sort_by(|a, count_a, b, count_b| count_b.cmp(count_a).then_with(|| a.cmp(b)));
    let count: usize = counts.values().sum();
    let certain = judged.rows.len() - count;
    (count > 0).then_some(LeftOut { count, why: counts, show_with: SHOW_WITH, certain })
}
