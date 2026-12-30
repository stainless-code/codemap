use codemap_answers::Row;
use codemap_recipes::Group;
use rustc_hash::FxHashSet;
use serde_json::Value;

/// How many findings there are. Some recipes have several rows for one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Findings {
    pub count: usize,
    /// `2 cycles, 7 rows`
    pub in_words: String,
}

impl Findings {
    pub fn count(rows: &[Row], group: Option<&Group>) -> Result<Self, String> {
        group.map_or_else(|| Ok(Self::rows(rows.len())), |group| Self::in_groups(rows, group))
    }

    /// Each row is one.
    pub fn rows(count: usize) -> Self {
        Self { count, in_words: count.to_string() }
    }

    pub fn in_groups(rows: &[Row], group: &Group) -> Result<Self, String> {
        let mut groups = FxHashSet::default();
        let mut without = 0;
        for row in rows {
            match group_of(row, group)? {
                Value::Null => without += 1,
                value => {
                    groups.insert(value);
                }
            }
        }
        let count = groups.len() + without;
        let in_words = format!("{}, {}", amount(count, &group.noun), amount(rows.len(), "row"));
        Ok(Self { count, in_words })
    }
}

pub(crate) fn group_of<'a>(row: &'a Row, group: &Group) -> Result<&'a Value, String> {
    let Group { column, .. } = group;
    row.get(column).ok_or_else(|| {
        format!("The query result has no column \"{column}\", but the recipe's `group:` names it.")
    })
}

fn amount(count: usize, noun: &str) -> String {
    format!("{count} {noun}{}", if count == 1 { "" } else { "s" })
}
