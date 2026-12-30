//! What an answer doesn't know, or doesn't show. Without a word about it, an
//! empty list would look like good news.

mod cut;
mod member_calls;
mod missing;
mod unclear;
mod unread;
mod unsafe_list;
mod untied;

use codemap_answers::errors;
use codemap_db::rusqlite::types::Value;
use codemap_db::rusqlite::{self, Connection};
use codemap_impact::Problem;
use codemap_project::Config;

use crate::Question;
use crate::tables::add_tables;

pub use missing::why_no_base;
pub use unsafe_list::UnsafeLists;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Notices {
    pub messages: Vec<String>,
    /// Why the answer has no number at all. A count would then be a lie.
    pub not_measured: Option<String>,
}

/// Something that the index doesn't have, although the question reads it.
struct Missing {
    message: String,
    /// The answer says nothing without it.
    is_blind: bool,
}

impl Question<'_> {
    /// `gaps` are files that a text search left out.
    pub fn notices(
        &self,
        db: &Connection,
        config: &Config,
        gaps: &[String],
    ) -> Result<Notices, String> {
        let mut notices = self.notices_without_cut(db, config, gaps)?;
        notices.messages.extend(self.cut_notice(db, None));
        Ok(notices)
    }

    /// For somebody who asks for the [`Self::cut_notice`] with the rows at hand.
    pub fn notices_without_cut(
        &self,
        db: &Connection,
        config: &Config,
        gaps: &[String],
    ) -> Result<Notices, String> {
        // Some notices ask the question again.
        add_tables(db, config, self.sql)?;
        self.find_notices(db, config, gaps).map_err(|problem| match problem {
            Problem::Refused(reason) => reason,
            Problem::Index(error) => errors::explain(&error, db, self.sql, self.recipe.is_none()),
        })
    }

    fn find_notices(
        &self,
        db: &Connection,
        config: &Config,
        gaps: &[String],
    ) -> Result<Notices, Problem> {
        let missing = missing::find(self, db, config)?;
        let mut notices = Notices {
            not_measured: missing.iter().find(|one| one.is_blind).map(|one| one.message.clone()),
            messages: missing.into_iter().map(|one| one.message).collect(),
        };
        let messages = &mut notices.messages;
        messages.extend(UnsafeLists::new(db, config).notices(self.recipe_id())?);
        messages.extend(unread::crowded_folder(self, db)?);
        messages.extend(unclear::exports(self, db, config)?);
        messages.extend(untied::uses(self, db)?);
        if self.recipe.is_none() {
            messages.extend(member_calls::find(db, self.sql)?);
        }
        messages.extend_from_slice(gaps);
        Ok(notices)
    }

    /// How many rows the limits of the recipe left out. `rows` are those that
    /// were shown, if they are at hand.
    pub fn cut_notice(
        &self,
        db: &Connection,
        rows: Option<&[codemap_answers::Row]>,
    ) -> Option<String> {
        cut::find(self, db, rows)
    }

    /// The value of a parameter.
    fn value(&self, name: &str) -> Option<&Value> {
        let params = self.recipe?.params();
        self.values.get(params.iter().position(|param| param.name == name)?)
    }

    fn text(&self, name: &str) -> &str {
        match self.value(name) {
            Some(Value::Text(text)) => text,
            _ => "",
        }
    }

    /// The id of the recipe, or `""`.
    fn recipe_id(&self) -> &str {
        self.recipe.map_or("", |recipe| &recipe.id)
    }
}

fn has_rows(db: &Connection, sql: &str) -> rusqlite::Result<bool> {
    db.prepare(sql)?.exists([])
}

fn texts(db: &Connection, sql: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare(sql)?.query_map([], |row| row.get(0))?.collect()
}

/// `a, b, c and 2 more`
fn first_files(files: &[String]) -> String {
    const NAMED: usize = 3;
    let named = files.iter().take(NAMED).map(String::as_str).collect::<Vec<_>>().join(", ");
    match files.len().checked_sub(NAMED).filter(|more| *more > 0) {
        Some(more) => format!("{named} and {more} more"),
        None => named,
    }
}
