use std::sync::LazyLock;

use codemap_answers::sql;
use codemap_db::rusqlite::{self, Connection};
use codemap_text::js;
use regex::Regex;

/// Enough to say how it is.
const MOST_COUNTED: usize = 1000;

const CALLS: &str = r#"
    SELECT callee_name, count(*) AS calls
    FROM (
      SELECT c.callee_name
      FROM "references" r
      CROSS JOIN calls c ON c.file_path = r.file_path
        AND c.line_start = r.line_start AND c.column_start = r.column_start
      WHERE r.name = ? AND r.kind = 'member'
      LIMIT 1000
    )
    GROUP BY callee_name
    ORDER BY calls DESC, callee_name"#;

/// `callee_name = 'save'` finds no `api.save()`.
pub(super) fn find(db: &Connection, query: &str) -> rusqlite::Result<Vec<String>> {
    let mut notices = Vec::new();
    if !sql::reads(query, "calls") {
        return Ok(notices);
    }
    for name in asked_names(query) {
        if db.prepare("SELECT 1 FROM calls WHERE callee_name = ?")?.exists([&name])? {
            continue;
        }
        let found: Vec<(String, i64)> = db
            .prepare(CALLS)?
            .query_map([&name], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?;
        let Some((most, _)) = found.first() else {
            continue;
        };
        let total = found.iter().map(|(_, calls)| calls).sum::<i64>();
        let total = usize::try_from(total).unwrap_or_default();
        let at_least = if total == MOST_COUNTED { "at least " } else { "" };
        let calls = if total == 1 { "call" } else { "calls" };
        notices.push(format!(
            "No call has the callee_name `{name}`, because it includes the object: {at_least}{} {calls} such as `{most}`. Write callee_name GLOB '*.{name}', or use `impact` for the callers.",
            js::with_commas(total)
        ));
    }
    Ok(notices)
}

fn asked_names(query: &str) -> Vec<String> {
    static NAME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[\p{ID_Continue}$#]+$").expect("a valid pattern"));
    let mut names: Vec<String> = Vec::new();
    for tokens in sql::tokens(query).windows(3) {
        if let [column, "=", value] = tokens
            && column.eq_ignore_ascii_case("callee_name")
            && let Some(name) = value.strip_prefix('\'').and_then(|name| name.strip_suffix('\''))
            && NAME.is_match(name)
            && !names.iter().any(|known| known == name)
        {
            names.push(name.to_owned());
        }
    }
    names
}
