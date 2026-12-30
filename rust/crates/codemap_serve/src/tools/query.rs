use codemap_answers::{Rows, errors, sql};
use serde::Deserialize;
use serde_json::Value;

use super::read;
use crate::answer::{Answer, Failure};
use crate::server::{Call, Server};

#[derive(Deserialize)]
struct Query {
    sql: String,
    #[serde(default)]
    summary: bool,
    format: Option<String>,
    // Not here yet
    changed_since: Option<String>,
    group_by: Option<String>,
    badge_style: Option<String>,
    baseline: Option<String>,
    texts: Option<Vec<String>>,
    regex: Option<bool>,
    ignore_case: Option<bool>,
    whole_word: Option<bool>,
    r#in: Option<String>,
}

impl Query {
    fn missing(&self) -> Option<&'static str> {
        let later = [
            ("changed_since", self.changed_since.is_some()),
            ("group_by", self.group_by.is_some()),
            ("format", self.format.as_deref().is_some_and(|format| format != "json")),
            ("badge_style", self.badge_style.is_some()),
            ("baseline", self.baseline.is_some()),
            ("texts", self.texts.is_some()),
            ("regex", self.regex.is_some()),
            ("ignore_case", self.ignore_case.is_some()),
            ("whole_word", self.whole_word.is_some()),
            ("in", self.r#in.is_some()),
        ];
        later.into_iter().find_map(|(name, is_asked)| is_asked.then_some(name))
    }
}

pub(super) fn answer(server: &'static Server, args: Value, call: &Call) -> Result<Answer, Failure> {
    let query: Query = read(args)?;
    if let Some(name) = query.missing() {
        return Err(Failure::new(
            501,
            format!("This version of codemap doesn't have the argument `{name}` yet."),
        ));
    }
    let index = server.index.open(&server.project.config, "This query", call)?;
    let sql = &query.sql;
    let rows = sql::check(sql).and_then(|()| {
        Rows::read(&index.db, sql, &[])
            .map_err(|error| errors::explain(&error, &index.db, sql, true))
    });
    let rows = rows.map_err(|reason| Failure::new(400, reason))?;
    let json =
        if query.summary { format!("{{\"count\":{}}}", rows.rows.len()) } else { rows.to_json() };
    Ok(Answer { freshness: Some(index.freshness), ..Answer::json(json) })
}
