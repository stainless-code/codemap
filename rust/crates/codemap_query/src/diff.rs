//! Rows before and now: which are new, and which are gone.

use codemap_answers::Row;
use codemap_recipes::{Group, Recipe};
use codemap_text::js;
use rustc_hash::FxHashMap;
use serde_json::{Value, json};

use crate::changed::PATHS;
use crate::findings::group_of;
use crate::row_key::row_key;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Difference {
    pub added: Vec<Row>,
    pub removed: Vec<Row>,
}

/// Rows with the same key belong together, one with one. The rest is new or
/// gone.
pub fn diff_rows(
    before: &[Row],
    now: &[Row],
    key: impl Fn(&Row) -> Result<String, String>,
) -> Result<Difference, String> {
    let keys = |rows: &[Row]| rows.iter().map(&key).collect::<Result<Vec<_>, _>>();
    let (keys_before, keys_now) = (keys(before)?, keys(now)?);
    Ok(Difference {
        added: unmatched(now, &keys_now, &keys_before),
        removed: unmatched(before, &keys_before, &keys_now),
    })
}

fn unmatched(rows: &[Row], keys: &[String], others: &[String]) -> Vec<Row> {
    let mut left: FxHashMap<&str, usize> = FxHashMap::default();
    for key in others {
        *left.entry(key).or_default() += 1;
    }
    let mut unmatched = Vec::new();
    for (row, key) in rows.iter().zip(keys) {
        match left.get_mut(&**key) {
            Some(count) if *count > 0 => *count -= 1,
            _ => unmatched.push(row.clone()),
        }
    }
    unmatched
}

/// The rows that a change brings. `moved` gives the path now for the path
/// before, and is only asked if that can matter.
pub fn introduced_rows(
    before: &[Row],
    now: &[Row],
    recipe: Option<&Recipe>,
    moved: impl FnOnce() -> FxHashMap<String, String>,
) -> Result<Vec<Row>, String> {
    let Difference { added, removed } = compare(before, now, recipe)?;
    if added.is_empty() || removed.is_empty() {
        return Ok(added);
    }
    let moved = moved();
    if moved.is_empty() {
        return Ok(added);
    }
    let columns = path_columns(recipe.map(|recipe| &*recipe.id));
    let mut before = before.to_vec();
    for row in &mut before {
        for column in &columns {
            if let Some(Value::String(path)) = row.get_mut(*column)
                && let Some(now) = moved.get(path)
            {
                path.clone_from(now);
            }
        }
    }
    Ok(compare(&before, now, recipe)?.added)
}

/// A finding with several rows first looks for the same one, then a row for a
/// row in any other.
fn compare(before: &[Row], now: &[Row], recipe: Option<&Recipe>) -> Result<Difference, String> {
    let identity = recipe.and_then(|recipe| recipe.identity.as_ref());
    let key = |row: &Row| row_key(row, identity);
    let Some(group) = recipe.and_then(|recipe| recipe.group.as_ref()) else {
        return diff_rows(before, now, key);
    };
    let with_group = |row: &Row, group: &Group| -> Result<String, String> {
        Ok(js::stringify(&json!([key(row)?, group_of(row, group)?])))
    };
    let Difference { added, removed } = diff_rows(before, now, |row| with_group(row, group))?;
    diff_rows(&removed, &added, key)
}

/// The columns with a path in the rows of a recipe.
pub fn path_columns(recipe: Option<&str>) -> Vec<&'static str> {
    let own: &[&str] = match recipe {
        Some("call-path") => &["caller_name", "callee_name"],
        Some("copies-of-file") => &["copy_file"],
        Some("rule-violations") => &["matched_value"],
        Some("type-ancestors") => &["ancestor_file_path"],
        Some("type-descendants") => &["descendant_file_path"],
        _ => &[],
    };
    PATHS.iter().chain(own).copied().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(rows: &Value) -> Vec<Row> {
        rows.as_array().unwrap().iter().map(|row| row.as_object().unwrap().clone()).collect()
    }

    #[test]
    fn a_moved_file_brings_nothing_new() {
        let before = rows(&json!([{ "file_path": "a.ts", "name": "x" }]));
        let now = rows(
            &json!([{ "file_path": "b.ts", "name": "x" }, { "file_path": "b.ts", "name": "y" }]),
        );
        let moved = || FxHashMap::from_iter([("a.ts".to_owned(), "b.ts".to_owned())]);
        assert_eq!(introduced_rows(&before, &now, None, moved).unwrap(), now[1..]);
        assert_eq!(introduced_rows(&before, &now, None, FxHashMap::default).unwrap(), now);
    }

    #[test]
    fn each_row_stands_for_one() {
        let one = rows(&json!([{ "name": "x" }]));
        let two = [one.clone(), one.clone()].concat();
        let difference = diff_rows(&one, &two, |row| row_key(row, None)).unwrap();
        assert_eq!(difference, Difference { added: one, removed: Vec::new() });
    }
}
