//! `fan-in shows 10 of 344 rows.`

use codemap_answers::{Row, Rows};
use codemap_db::rusqlite::Connection;
use codemap_db::rusqlite::types::Value;
use codemap_recipes::{Group, is_list_limit};
use codemap_text::js;

use super::uncertain;
use crate::changed::touches;
use crate::findings::Findings;
use crate::tables::views;
use crate::{Prepared, Question};

/// Lists that people take for complete.
const LISTS: [&str; 10] = [
    "unimported-exports",
    "exported-functions-without-callers",
    "unreached-files",
    "public-api",
    "package-usage",
    "package-mismatches",
    "importers-of-file",
    "copies-of-file",
    "find-call-sites",
    "find-symbol-references",
];

struct Limit<'a> {
    name: &'a str,
    /// Its place in the values.
    at: usize,
    value: i64,
    /// The value that leaves out nothing.
    none: i64,
}

pub(super) fn find(asked: &Prepared, rows: Option<&[Row]>) -> Option<String> {
    let Prepared { question, db, .. } = asked;
    let recipe = question.recipe?;
    let limits: Vec<Limit> = recipe
        .params()
        .iter()
        .zip(question.values)
        .enumerate()
        .filter_map(|(at, (param, value))| {
            let none = param.no_limit.as_ref().and_then(serde_json::Value::as_f64).unwrap_or(-1.0);
            #[expect(clippy::cast_possible_truncation, reason = "a small whole number")]
            let none = none as i64;
            match value {
                Value::Integer(value)
                    if is_list_limit(&param.name) && *value >= 0 && *value != none =>
                {
                    Some(Limit { name: &param.name, at, value: *value, none })
                }
                _ => None,
            }
        })
        .collect();
    let first = limits.first()?;
    // Then somebody has asked for less than all.
    let shows_all = recipe.params().iter().any(|param| {
        is_list_limit(&param.name) && param.no_limit.is_some() && param.default == param.no_limit
    });
    let is_told = shows_all || LISTS.contains(&&*recipe.id) || recipe.group.is_some();
    if rows.is_none() && !is_told {
        return None;
    }
    let are_groups = limits.iter().all(|limit| limit.name == "group_limit");
    let group = recipe.group.as_ref().filter(|_| are_groups);
    let judged = asked.judged().ok().flatten().filter(|_| question.changed_files.is_none());
    let edits = asked.count_edits().ok()?;
    let count = Count { question, db, group, judged, edits };
    // A query that can't be counted has no notice. It isn't worth a failure.
    let (shown, total, cutting) = count.compare(first, &limits, rows).ok()??;
    let unit = group.map_or_else(|| "rows".to_owned(), |group| format!("{}s", group.noun));
    let place = if question.changed_files.is_some() { " in changed files" } else { "" };
    let names: Vec<String> =
        cutting.iter().map(|limit| format!("{} ({} for all)", limit.name, limit.none)).collect();
    let has_prefix = recipe.params().iter().any(|param| param.name == "path_prefix");
    let folder = if has_prefix { " or pass a folder as path_prefix" } else { "" };
    let end = if cutting.len() > 1 { "s" } else { "" };
    Some(format!(
        "{} shows {} of {} {unit}{place}. For the rest, raise the parameter{end} {}{folder}.",
        recipe.id,
        js::with_commas(shown),
        js::with_commas(total),
        names.join(" and ")
    ))
}

struct Count<'a> {
    question: &'a Question<'a>,
    db: &'a Connection,
    group: Option<&'a Group>,
    /// Then nobody has to ask again.
    judged: Option<&'a Rows>,
    edits: Option<usize>,
}

type Cut<'a> = (usize, usize, Vec<&'a Limit<'a>>);

impl Count<'_> {
    /// How many are shown, how many there are, and the limits that cut.
    fn compare<'a>(
        &self,
        first: &Limit,
        limits: &'a [Limit<'a>],
        rows: Option<&[Row]>,
    ) -> Result<Option<Cut<'a>>, String> {
        let all: Vec<&Limit> = limits.iter().collect();
        let total = self.without(&all)?;
        let is_limit_of_count = limits.len() == 1
            && self.question.changed_files.is_none()
            && (self.group.is_some() || first.name == "row_limit");
        let shown = match rows {
            Some(rows) => Findings::count(rows, self.group)?.count,
            None if is_limit_of_count => usize::try_from(first.value).unwrap_or(usize::MAX),
            None => self.without(&[])?,
        };
        if total <= shown {
            return Ok(None);
        }
        let mut cutting = all.clone();
        if limits.len() > 1 {
            let mut alone = Vec::new();
            for limit in &all {
                let others: Vec<&Limit> =
                    all.iter().copied().filter(|other| other.at != limit.at).collect();
                if self.without(&others)? < total {
                    alone.push(*limit);
                }
            }
            if !alone.is_empty() {
                cutting = alone;
            }
        }
        Ok(Some((shown, total, cutting)))
    }

    /// How many there are if these limits don't count.
    fn without(&self, lifted: &[&Limit]) -> Result<usize, String> {
        if let Some(edits) = self.edits.filter(|_| !lifted.is_empty()) {
            return Ok(edits);
        }
        if let Some(judged) = self.judged.filter(|_| !lifted.is_empty()) {
            let is_certain = uncertain::is_certain(judged);
            return Ok(judged.rows.iter().filter(|row| is_certain(row)).count());
        }
        let mut values = self.question.values.to_vec();
        for limit in lifted {
            values[limit.at] = Value::Integer(limit.none);
        }
        let sql = js::trim(self.question.sql);
        let list = format!("({}\n)", sql.strip_suffix(';').unwrap_or(sql));
        let read =
            |sql: &str| views::read(self.db, sql, &values, None).map_err(|error| error.to_string());
        if let Some(files) = self.question.changed_files {
            let mut found = read(&format!("SELECT * FROM {list}"))?;
            let is_touched = touches(&found.columns, files);
            found.rows.retain(|row| is_touched(row));
            return Ok(match self.group {
                Some(group) => Findings::in_groups(&found.to_objects(), group)?.count,
                None => found.rows.len(),
            });
        }
        let count = self.group.map_or_else(
            || "count(*)".to_owned(),
            |group| {
                let column = format!("listed.\"{}\"", group.column.replace('"', "\"\""));
                format!("count(DISTINCT {column}) + count(*) - count({column})")
            },
        );
        let counted = read(&format!("SELECT {count} FROM {list} listed"))?;
        match counted.rows.first().and_then(|row| row.first()) {
            Some(Value::Integer(count)) => Ok(usize::try_from(*count).unwrap_or_default()),
            _ => Ok(0),
        }
    }
}
