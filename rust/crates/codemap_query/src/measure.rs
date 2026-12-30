//! Where the number of a row stands among the same numbers of the project:
//! `--position`. And what it was at the base: `--base`.

use std::path::Path;
use std::sync::LazyLock;

use codemap_db::rusqlite::types::Value;
use codemap_recipes::{Catalog, Measure, Recipe, Resolved, Values, no_limits};
use codemap_text::js;
use regex::{Captures, Regex};

/// A position among fewer things says nothing.
const MIN_COMPARED: usize = 20;

/// The name that [`codemap_answers::errors`] knows, for a recipe whose
/// `measure:` names a column that it doesn't have.
const ALIAS: &str = codemap_answers::errors::MEASURE_ALIAS;

/// A recipe that measures something, with its SQL twice: once for the rows that
/// somebody wants, and once for all things that they are compared with.
#[derive(Clone, Debug)]
pub struct Measured<'a> {
    id: &'a str,
    measure: &'a Measure,
    things: &'a str,
    listed: String,
    everything: String,
}

impl<'a> Measured<'a> {
    /// `given` are the parameters that somebody typed. Paths in them count from
    /// `root`.
    pub fn new(
        recipe: &'a Recipe,
        given: &Values,
        root: &Path,
        catalog: &Catalog,
    ) -> Result<Self, String> {
        let Some(measure) = &recipe.measure else {
            let measuring = catalog.all().into_iter().filter(|recipe| recipe.measure.is_some());
            let ids: Vec<String> = measuring.map(|recipe| recipe.id).collect();
            return Err(format!(
                "codemap: recipe \"{}\" measures nothing, so its rows have no position and no base value. These recipes do: {}.",
                recipe.id,
                ids.join(", ")
            ));
        };
        let Resolved(values) = recipe.resolve(given, Some(root))?;
        let mut unlimited = given.clone();
        unlimited.extend(no_limits(recipe.params()));
        let Resolved(all) = recipe.resolve(&unlimited, Some(root))?;
        let mut params = recipe.params().iter().zip(&values);
        let things = params.find_map(|(param, value)| {
            param.things.as_deref().filter(|_| *value == Value::Integer(1))
        });
        Ok(Self {
            id: &recipe.id,
            measure,
            things: things.unwrap_or(&measure.things),
            listed: with_literals(&recipe.sql, &values),
            everything: with_literals(&recipe.sql, &all),
        })
    }

    /// The rows of the recipe, with more columns: the position of each, and its
    /// value at the base. For the latter it needs one value, a list as
    /// `base_values` of `codemap_changes` gives it. Otherwise it runs anywhere.
    pub fn sql(&self, has_position: bool, has_base: bool) -> String {
        let row = self.columns_in("listed");
        let mut tables = vec![
            format!("listed AS (\nSELECT * FROM (\n{}\n) LIMIT -1)", self.listed),
            self.measured(),
        ];
        let mut columns = vec![
            "listed.*".to_owned(),
            format!("{} AS measured", quoted_text(&self.measure.column)),
        ];
        let mut joins = vec!["FROM listed".to_owned()];
        if has_position {
            tables.push(POSITIONS.to_owned());
            let group = format!(
                "{} || CASE WHEN groups.in_tests THEN ' in tests' ELSE ' outside tests' END",
                quoted_text(self.things)
            );
            columns.push(format!(
                "CASE WHEN compared >= {MIN_COMPARED} THEN 1000 * smaller / compared / 10.0 END AS position_pct"
            ));
            columns.push(format!(
                "CASE WHEN compared >= {MIN_COMPARED}
    THEN compared || ' ' || {group}
    ELSE {group} || ': ' || compared || ', a position needs {MIN_COMPARED}' END AS compared_with"
            ));
            let Columns { value, in_tests, .. } = &row;
            joins.push(format!(
                "LEFT JOIN groups ON groups.in_tests = ({in_tests})
LEFT JOIN positions ON positions.value = {value} AND positions.in_tests = groups.in_tests"
            ));
        }
        if has_base {
            tables.push(BASE_VALUES.to_owned());
            columns.push("base_values.value AS base_value".to_owned());
            let Columns { path, name, .. } = &row;
            joins.push(format!(
                "LEFT JOIN base_values ON base_values.path = {path} AND base_values.name = {name}"
            ));
        }
        format!(
            "WITH {}\nSELECT {}\n{}",
            tables.join(",\n"),
            columns.join(",\n  "),
            joins.join("\n")
        )
    }

    /// All things with their values, for an index of the base. Two things with
    /// one name in one file can't be told apart, so they are left out.
    pub fn base_sql(&self) -> String {
        format!(
            "WITH {}
SELECT path, name, value FROM measured GROUP BY path, name HAVING COUNT(*) = 1",
            self.measured()
        )
    }

    fn measured(&self) -> String {
        let alias = format!("{ALIAS}{}", self.id);
        let Columns { path, name, value, in_tests } = self.columns_in(&alias);
        format!(
            "measured AS MATERIALIZED (
SELECT {path} AS path, {name} AS name, {value} AS value, {in_tests} AS in_tests
FROM (
{}
) AS {})",
            self.everything,
            quoted_name(&alias)
        )
    }

    fn columns_in(&self, rows: &str) -> Columns {
        let of = |name: &str| format!("{}.{}", quoted_name(rows), quoted_name(name));
        let Measure { column, path, name, .. } = self.measure;
        Columns {
            path: of(path),
            name: name
                .as_ref()
                .map_or_else(|| "''".to_owned(), |name| format!("COALESCE({}, '')", of(name))),
            value: of(column),
            in_tests: format!("{} IN (SELECT path FROM test_files)", of(path)),
        }
    }
}

const POSITIONS: &str = "positions AS (
SELECT in_tests, value,
  SUM(COUNT(*)) OVER (PARTITION BY in_tests ORDER BY value) - COUNT(*) AS smaller
FROM measured WHERE value IS NOT NULL GROUP BY in_tests, value),
groups AS (
SELECT in_tests, COUNT(value) AS compared FROM measured GROUP BY in_tests)";

const BASE_VALUES: &str = "base_values AS MATERIALIZED (
SELECT value ->> 0 AS path, value ->> 1 AS name, value ->> 2 AS value FROM json_each(?)
WHERE (value ->> 0, value ->> 1) IN (
  SELECT path, name FROM measured GROUP BY path, name HAVING COUNT(*) = 1
))";

/// How to read a thing from rows of the recipe.
struct Columns {
    path: String,
    /// `''` for a recipe that measures whole files.
    name: String,
    value: String,
    in_tests: String,
}

/// SQL with the values in it, because the same `?` has another value in the
/// second copy. A `;` would end the query around it.
fn with_literals(sql: &str, values: &[Value]) -> String {
    static PLACES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r#"(?x) --[^\n]* | /\*(?s:.*?)\*/
             | '(?:''|[^'])*' | "(?:""|[^"])*" | `[^`]*` | \[[^\]]*\]
             | ; | \?(?<number>\d*)"#,
        )
        .expect("a valid pattern")
    });
    let mut highest = 0;
    let filled = PLACES.replace_all(sql, |place: &Captures| {
        let Some(number) = place.name("number") else {
            return if &place[0] == ";" { String::new() } else { place[0].to_owned() };
        };
        let number: usize = number.as_str().parse().unwrap_or(highest + 1);
        highest = highest.max(number);
        let value = number.checked_sub(1).and_then(|at| values.get(at));
        format!("({})", value.map_or_else(|| "NULL".to_owned(), literal))
    });
    filled.into_owned()
}

fn literal(value: &Value) -> String {
    match value {
        Value::Integer(number) => number.to_string(),
        Value::Real(number) => js::number(*number),
        Value::Text(text) => quoted_text(text),
        Value::Null | Value::Blob(_) => "NULL".to_owned(),
    }
}

fn quoted_name(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn quoted_text(text: &str) -> String {
    format!("'{}'", text.replace('\'', "''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn puts_values_only_where_sqlite_would() {
        let values = ["a'b", "c", "d"]
            .map(|text| Value::Text(text.to_owned()))
            .into_iter()
            .chain([Value::Integer(-1)]);
        let values: Vec<Value> = values.collect();
        let filled = |sql: &str| with_literals(sql, &values);
        assert_eq!(filled("SELECT ?, ?;"), "SELECT ('a''b'), ('c')");
        // A plain one comes after the highest number so far.
        assert_eq!(filled("?2 ?1 ? x-?4 ?9"), "('c') ('a''b') ('d') x-(-1) (NULL)");
        let not_values = "-- ? it's\n/* ?; */ '?;''?' \"?\" `?` [?;]";
        assert_eq!(filled(not_values), not_values);
    }
}
