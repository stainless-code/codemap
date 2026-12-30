//! Answers with more around the rows, as `--json` prints them and as servers
//! send them.

use codemap_answers::Row;
use codemap_recipes::Action;
use serde_json::{Value, json};

use crate::baselines::Baseline;
use crate::diff::Difference;
use crate::groups::{GroupBy, RowGroup};

/// How an answer is shown.
#[derive(Clone, Copy, Debug)]
pub struct Shape<'a> {
    /// What to do with the rows.
    pub actions: &'a [Action],
    /// Otherwise a number would be a lie.
    pub is_measured: bool,
    /// Numbers, no rows.
    pub is_summary: bool,
}

impl Shape<'_> {
    /// Whether the actions are of use: a row that has its own needs no others.
    pub fn needs_actions(&self, rows: &[Row]) -> bool {
        !self.actions.is_empty() && rows.iter().any(|row| !row.contains_key("actions"))
    }

    pub fn groups(&self, by: GroupBy, groups: Vec<RowGroup>) -> Value {
        let mut answer = json!({ "group_by": by });
        let has_use = groups.iter().any(|group| self.needs_actions(&group.rows));
        if !self.is_summary && has_use {
            answer["actions"] = json!(self.actions);
        }
        let is_known = !self.is_summary || self.is_measured;
        let groups = groups.into_iter().map(|RowGroup { key, count, rows }| {
            let mut entry = json!({ "key": key, "count": is_known.then_some(count) });
            if !self.is_summary {
                entry["rows"] = rows.into_iter().collect();
            }
            entry
        });
        answer["groups"] = groups.collect();
        answer
    }

    /// `count` is how many rows there are now.
    pub fn comparison(&self, baseline: &Baseline, difference: Difference, count: usize) -> Value {
        let Difference { added, removed } = difference;
        let number = |number: usize| self.is_measured.then_some(number);
        let mut answer = json!({ "baseline": baseline, "current_row_count": number(count) });
        if !self.is_measured || self.is_summary {
            answer["added"] = number(added.len()).into();
            answer["removed"] = number(removed.len()).into();
        } else {
            if self.needs_actions(&added) {
                answer["actions"] = json!(self.actions);
            }
            answer["added"] = added.into_iter().collect();
            answer["removed"] = removed.into_iter().collect();
        }
        answer
    }
}

impl Baseline {
    /// What saving it answers.
    pub fn saved(&self) -> Value {
        let Self { name, recipe_id, row_count, git_ref, created_at } = self;
        json!({
            "saved": name,
            "recipe_id": recipe_id,
            "row_count": row_count,
            "git_ref": git_ref,
            "created_at": created_at,
        })
    }
}
