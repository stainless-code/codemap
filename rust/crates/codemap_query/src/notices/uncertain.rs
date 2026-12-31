//! What a list of unused things leaves out, because something may use it.

use codemap_answers::{Rows, sql};
use codemap_db::has_query_table;
use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection};
use codemap_text::{has_python_ending, js};
use indexmap::IndexMap;
use schemars::JsonSchema;
use serde::Serialize;

use crate::Question;
use crate::tables::views;

/// Lists everything that may be used, too.
const SWITCH: &str = "include_uncertain";
/// How `params` have it on the command line.
const SHOW_WITH: &str = "include_uncertain=1";

/// Nobody imports it, and its own file uses it.
const IN_OWN_FILE: &str = "in_own_file";
/// Why it says that. In Python, `only_in_all` is the other reason: then the line in
/// `__all__` can go.
const ONLY_IN_OWN_FILE: &str = "only_in_own_file";

/// Others can have installed the package around it.
pub(super) const IN_PUBLIC_PACKAGE: &str = "in_public_package";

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
    /// How many of these their own file uses. Only for a list of exports.
    #[serde(skip)]
    in_own_file: Option<usize>,
}

/// What the values of `why` say behind a number.
const REASONS: [(&str, &str); 28] = [
    ("behind_link", "that another package may use through a symbolic link"),
    ("called_by_other_code", "that C, assembly or a line such as `//go:linkname` names"),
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
    (IN_PUBLIC_PACKAGE, "that a public package offers to others"),
    ("loaded_by_computed_name", "in files that code loads by a computed name"),
    ("loaded_by_framework", "that a framework offers to all files by name"),
    ("looks_like_config", "in files that look like the config of a tool"),
    ("member", "that are members, whose uses codemap doesn't follow"),
    ("named_by_computed_name", "that code may ask for by a computed name"),
    ("named_in_text", "that a string, a config or the documentation names"),
    (
        "not_followed",
        "in a language, or behind a component file, whose names codemap doesn't follow",
    ),
    ("other_condition", "that an import takes only under a condition such as `browser`"),
    ("package_without_start", "in packages of which codemap knows no start"),
    ("passed_on", "that a file passes on to nobody"),
    ("registered_by_base", "that their base class may register"),
    ("runs_when_loaded", "whose code runs when it's loaded"),
    ("same_name_in_folder", "that several files have, so code may ask each for it"),
    ("syntax_error", "in a file with a syntax error"),
    ("test_data", "in folders with test data, which tests read as files"),
];

impl LeftOut {
    /// For people. Programs get the numbers. A short list alone would look like all
    /// there is.
    pub fn in_words(&self) -> String {
        // These are used for certain.
        let own = self.why.get(ONLY_IN_OWN_FILE).copied().unwrap_or_default();
        let unclear = self.why.iter().filter(|(why, _)| *why != ONLY_IN_OWN_FILE);
        let shown = unclear.map(|(why, count)| {
            let known = REASONS.iter().find(|(reason, _)| reason == why);
            let reason = known.map_or(&**why, |(_, words)| words);
            format!("{} {reason}", js::with_commas(*count))
        });
        let shown: Vec<String> = shown.collect();
        let start = match self.certain {
            certain @ 1.. if let Some(in_own_file) = self.in_own_file => {
                without_import(certain, in_own_file)
            }
            0 => "Nothing looks unused.".to_owned(),
            1 => "1 looks unused.".to_owned(),
            many => format!("{} look unused.", js::with_commas(many)),
        };
        let mut sentences = vec![start];
        if self.count > own {
            sentences.push(format!(
                "{} more may be used in a way that codemap can't follow: {}.",
                js::with_commas(self.count - own),
                shown.join(", ")
            ));
        }
        if own > 0 {
            let are = if own == 1 { "is" } else { "are" };
            sentences.push(format!(
                "{} more {are} used, but only in {} own file.",
                js::with_commas(own),
                if own == 1 { "its" } else { "their" }
            ));
        }
        sentences.push(format!("`{}` lists them.", self.show_with));
        sentences.join(" ")
    }
}

/// Its own file still needs an export that nobody imports, or nothing does.
fn without_import(certain: usize, in_own_file: usize) -> String {
    let exports = match certain {
        1 => "1 export".to_owned(),
        many => format!("{} exports", js::with_commas(many)),
    };
    let own = match (in_own_file, certain) {
        (0, _) => String::new(),
        (1, 1) => " It is used in its own file: only its `export` can go.".to_owned(),
        (1, _) => " 1 of them is used in its own file: only its `export` can go.".to_owned(),
        (own, all) if own == all => {
            " They are all used in their own file: only their `export` can go.".to_owned()
        }
        (own, _) => format!(
            " {} of them are used in their own file: only their `export` can go.",
            js::with_commas(own)
        ),
    };
    format!("Nobody seems to import {exports}.{own}")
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

/// Scripts of Python can have no ending, and nothing else that has exports.
pub(super) fn is_python(path: &str) -> bool {
    has_python_ending(path) || !path.rsplit('/').next().unwrap_or(path).contains('.')
}

pub(super) fn column(rows: &Rows, name: &str) -> Option<usize> {
    rows.columns.iter().position(|column| column == name)
}

/// Whether a row is in the list without [`SWITCH`].
pub(crate) fn is_certain(rows: &Rows) -> impl Fn(&Vec<Value>) -> bool + use<> {
    let [used, why, file] = ["used", "why", "file_path"].map(|name| column(rows, name));
    move |row| {
        let text = |at: Option<usize>| match at.map(|at| &row[at]) {
            Some(Value::Text(text)) => text.as_str(),
            _ => "",
        };
        // In Python there is nothing to do about a name that only its own file uses.
        let is_fine = || text(why) == ONLY_IN_OWN_FILE && is_python(text(file));
        used.is_none() || text(used) == "no" || text(used) == IN_OWN_FILE && !is_fine()
    }
}

/// What the recipe gives without the uncertain ones.
pub(crate) fn certain_rows(question: &Question, judged: &Rows) -> Rows {
    let limit = question.row_limit().unwrap_or(usize::MAX);
    let is_certain = is_certain(judged);
    let rows = judged.rows.iter().filter(|row| is_certain(row)).take(limit).cloned().collect();
    Rows { columns: judged.columns.clone(), rows }
}

pub(super) fn left_out(question: &Question, judged: &Rows) -> Option<LeftOut> {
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
    let in_own_file = (question.bundled_id() == "unimported-exports").then(|| {
        // Only their `export` can go.
        let is_own =
            |row: &&Vec<Value>| is_certain(row) && row[why] == Value::Text(ONLY_IN_OWN_FILE.into());
        judged.rows.iter().filter(is_own).count()
    });
    let left_out = LeftOut { count, why: counts, show_with: SHOW_WITH, certain, in_own_file };
    (count > 0).then_some(left_out)
}
