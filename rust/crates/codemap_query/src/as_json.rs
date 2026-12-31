//! Answers with more around the rows, as `--json` prints them and as servers
//! send them.

use codemap_answers::{Row, RowSchema};
use codemap_recipes::{Action, ActionSchema};
use schemars::JsonSchema;
use serde::Serialize;

use crate::baselines::Baseline;
use crate::diff::Difference;
use crate::groups::{GroupBy, RowGroup};
use crate::notices::LeftOut;

/// How an answer is shown.
#[derive(Clone, Copy, Debug)]
pub struct Shape<'a> {
    /// What to do with the rows.
    pub actions: &'a [Action],
    /// Only of a list that leaves something out.
    pub left_out: Option<&'a LeftOut>,
    /// Otherwise a number would be a lie.
    pub is_measured: bool,
    /// Numbers, no rows.
    pub is_summary: bool,
}

/// How many rows there are.
#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
pub struct CountAnswer<'a> {
    /// `null` if the data for it is missing, such as coverage.
    count: Option<usize>,
    /// What isn't in the number, because something may use it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "LeftOut")]
    left_out: Option<&'a LeftOut>,
}

/// The rows in groups, the largest first.
#[derive(Debug, JsonSchema, Serialize)]
pub struct GroupedAnswer<'a> {
    group_by: GroupBy,
    /// What to do with the rows, from the recipe.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<ActionSchema>")]
    actions: Option<&'a [Action]>,
    /// What isn't in the groups, because something may use it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "LeftOut")]
    left_out: Option<&'a LeftOut>,
    groups: Vec<CountedGroup>,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "RowGroup")]
struct CountedGroup {
    key: String,
    /// `null` if the data for it is missing, such as coverage.
    count: Option<usize>,
    /// Not in a summary.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<RowSchema>")]
    rows: Option<Vec<Row>>,
}

/// What changed since a baseline.
#[derive(Debug, JsonSchema, Serialize)]
pub struct ComparisonAnswer<'a> {
    baseline: &'a Baseline,
    /// `null` if the data for it is missing, such as coverage.
    current_row_count: Option<usize>,
    /// What to do with the added rows, from the recipe.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<ActionSchema>")]
    actions: Option<&'a [Action]>,
    /// What isn't in the rows, because something may use it.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "LeftOut")]
    left_out: Option<&'a LeftOut>,
    added: RowsOrCount,
    removed: RowsOrCount,
}

/// A summary has only the number: `null` if the data for it is missing.
#[derive(Debug, JsonSchema, Serialize)]
#[serde(untagged)]
enum RowsOrCount {
    Rows(#[schemars(with = "Vec<RowSchema>")] Vec<Row>),
    Count(Option<usize>),
}

/// A baseline that was saved.
#[derive(Debug, JsonSchema, Serialize)]
pub struct SavedBaseline<'a> {
    /// Its name.
    saved: &'a str,
    recipe_id: Option<&'a str>,
    row_count: usize,
    /// The commit that was checked out.
    git_ref: Option<&'a str>,
    /// Milliseconds since 1970.
    created_at: i64,
}

/// A baseline that was deleted.
#[derive(Debug, JsonSchema, Serialize)]
pub struct DroppedBaseline<'a> {
    /// Its name.
    pub dropped: &'a str,
}

impl<'a> Shape<'a> {
    /// Whether the actions are of use: a row that has its own needs no others.
    pub fn needs_actions(&self, rows: &[Row]) -> bool {
        !self.actions.is_empty() && rows.iter().any(|row| !row.contains_key("actions"))
    }

    /// `count` is how many rows or findings there are.
    pub fn count(&self, count: usize) -> CountAnswer<'a> {
        CountAnswer { count: self.is_measured.then_some(count), left_out: self.left_out }
    }

    pub fn groups(&self, by: GroupBy, groups: Vec<RowGroup>) -> GroupedAnswer<'a> {
        let has_use = groups.iter().any(|group| self.needs_actions(&group.rows));
        let is_known = !self.is_summary || self.is_measured;
        let groups = groups.into_iter().map(|RowGroup { key, count, rows }| CountedGroup {
            key,
            count: is_known.then_some(count),
            rows: (!self.is_summary).then_some(rows),
        });
        GroupedAnswer {
            group_by: by,
            actions: (!self.is_summary && has_use).then_some(self.actions),
            left_out: self.left_out,
            groups: groups.collect(),
        }
    }

    /// `count` is how many rows there are now.
    pub fn comparison<'b>(
        &self,
        baseline: &'b Baseline,
        difference: Difference,
        count: usize,
    ) -> ComparisonAnswer<'b>
    where
        'a: 'b,
    {
        let Difference { added, removed } = difference;
        let has_rows = self.is_measured && !self.is_summary;
        let show = |rows: Vec<Row>| {
            if has_rows {
                RowsOrCount::Rows(rows)
            } else {
                RowsOrCount::Count(self.is_measured.then_some(rows.len()))
            }
        };
        ComparisonAnswer {
            baseline,
            current_row_count: self.is_measured.then_some(count),
            actions: (has_rows && self.needs_actions(&added)).then_some(self.actions),
            left_out: self.left_out,
            added: show(added),
            removed: show(removed),
        }
    }
}

impl Baseline {
    /// What saving it answers.
    pub fn saved(&self) -> SavedBaseline<'_> {
        SavedBaseline {
            saved: &self.name,
            recipe_id: self.recipe_id.as_deref(),
            row_count: self.row_count,
            git_ref: self.git_ref.as_deref(),
            created_at: self.created_at,
        }
    }
}
