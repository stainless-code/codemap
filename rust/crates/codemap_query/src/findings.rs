use codemap_answers::Rows;
use codemap_db::rusqlite::types::Value;
use codemap_recipes::Group;
use rustc_hash::FxHashSet;

/// How many findings there are. Some recipes have several rows for one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Findings {
    pub count: usize,
    /// `2 cycles, 7 rows`
    pub in_words: String,
}

impl Findings {
    pub fn count(
        columns: &[String],
        rows: &[Vec<Value>],
        group: Option<&Group>,
    ) -> Result<Self, String> {
        let Some(Group { column, noun }) = group else {
            return Ok(Self { count: rows.len(), in_words: rows.len().to_string() });
        };
        let Some(place) = columns.iter().position(|name| name == column) else {
            // Without rows, nobody misses the column.
            if rows.is_empty() {
                return Ok(Self { count: 0, in_words: format!("0 {noun}s, 0 rows") });
            }
            return Err(format!(
                "The query result has no column \"{column}\", but the recipe's `group:` names it."
            ));
        };
        let mut groups = FxHashSet::default();
        let mut without = 0;
        for row in rows {
            match &row[place] {
                Value::Null => without += 1,
                value => {
                    groups.insert(format!("{value:?}"));
                }
            }
        }
        let count = groups.len() + without;
        let in_words = format!("{}, {}", amount(count, noun), amount(rows.len(), "row"));
        Ok(Self { count, in_words })
    }

    pub fn of(rows: &Rows, group: Option<&Group>) -> Result<Self, String> {
        Self::count(&rows.columns, &rows.rows, group)
    }
}

fn amount(count: usize, noun: &str) -> String {
    format!("{count} {noun}{}", if count == 1 { "" } else { "s" })
}
