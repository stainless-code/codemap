//! A name in a question that nothing in the project has. The empty answer would
//! look like a finding: nothing extends it, nothing leads there.

use codemap_db::rusqlite::{self, Connection};
use codemap_index::IndexCoverage;

use super::Missing;
use crate::Question;

const SYMBOL: &str = "SELECT 1 FROM symbols WHERE name = ?";
const TYPE: &str = "SELECT 1 FROM symbols WHERE name = ? AND kind IN ('class', 'interface')";
/// Also a type of a library that something in the project extends.
const BASE: &str = "SELECT 1 FROM symbols
    WHERE name = ?1 AND kind IN ('class', 'interface', 'type')
    UNION ALL
    SELECT 1 FROM type_heritage WHERE base_simple_name = ?1";

/// What the name has to be, and which parameters have one.
fn asked(recipe: &str) -> Option<(&'static str, &'static str, &'static [&'static str])> {
    Some(match recipe {
        "call-path" => ("symbol", SYMBOL, &["from", "to"]),
        "migrate-deprecated" => ("symbol", SYMBOL, &["symbol"]),
        "type-ancestors" => ("class or interface", TYPE, &["symbol_name"]),
        "type-descendants" => ("class, interface or type", BASE, &["symbol_name"]),
        _ => return None,
    })
}

pub(super) fn find(
    question: &Question,
    db: &Connection,
    is_empty: impl FnOnce() -> Result<bool, String>,
) -> rusqlite::Result<Option<Missing>> {
    let Some((thing, sql, params)) = asked(question.bundled_id()) else { return Ok(None) };
    // Without files something else is wrong, and an index of a few doesn't know the
    // others.
    let is_whole =
        super::has_rows(db, "SELECT 1 FROM files")? && !IndexCoverage::read(db)?.is_partial();
    if !is_whole || !is_empty().unwrap_or(false) {
        return Ok(None);
    }
    let mut has = db.prepare(sql)?;
    for param in params {
        let name = question.text(param);
        if !has.exists([name])? {
            let message = format!(
                "No {thing} in the index is named `{name}`, so this empty list says nothing about it. Check the name."
            );
            return Ok(Some(Missing { message, is_blind: true }));
        }
    }
    Ok((question.bundled_id() == "call-path").then(|| no_way(question)))
}

fn no_way(question: &Question) -> Missing {
    let (way, also) = match question.text("via") {
        "dependencies" => ("imports", ""),
        "all" => ("calls or imports", ""),
        _ => ("calls", " `via=all` also follows imports between files."),
    };
    let [from, to] = ["from", "to"].map(|param| question.text(param));
    let message = format!("Codemap found no way from `{from}` to `{to}` through {way}.{also}");
    Missing { message, is_blind: false }
}
