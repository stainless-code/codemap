//! What an answer doesn't know, or doesn't show. Without a word about it, an
//! empty list would look like good news.

mod copied_imports;
mod cut;
mod member_calls;
mod missing;
mod uncertain;
mod unclear;
mod unfollowed;
mod unmeasured;
mod unread;
mod unsafe_list;
mod untied;

use codemap_answers::Row;
use codemap_db::rusqlite::{self, Connection};
use codemap_edits::rename_refusal;
use codemap_impact::Problem;

use crate::Prepared;

pub use missing::why_no_base;
pub use uncertain::LeftOut;
pub use unsafe_list::UnsafeLists;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Notices {
    pub messages: Vec<String>,
    pub left_out: Option<LeftOut>,
    /// Why the answer has no number at all. A count would then be a lie.
    pub not_measured: Option<String>,
}

/// Something that the index doesn't have, although the question reads it.
struct Missing {
    message: String,
    /// The answer says nothing without it.
    is_blind: bool,
}

impl Notices {
    /// For an answer that has no place for numbers.
    pub fn in_words(self) -> Vec<String> {
        let left_out = self.left_out.as_ref().map(LeftOut::in_words);
        self.messages.into_iter().chain(left_out).collect()
    }
}

impl Prepared<'_> {
    pub fn notices(&self) -> Result<Notices, String> {
        let mut notices = self.notices_without_cut()?;
        notices.messages.extend(self.cut_notice(None));
        if self.question.bundled_id() == "rename-preview" {
            let refusal = rename_refusal(self.db, self.config, self.question.values)
                .map_err(|problem| self.explain(problem))?;
            notices.messages.extend(refusal);
        }
        Ok(notices)
    }

    /// For somebody who asks for the [`Self::cut_notice`] with the rows at hand.
    pub fn notices_without_cut(&self) -> Result<Notices, String> {
        self.find_notices().map_err(|problem| match problem {
            Problem::Refused(reason) => reason,
            Problem::Index(error) => self.explain(codemap_edits::Problem::Index(error)),
        })
    }

    /// Why the answer says nothing at all, if it doesn't.
    pub fn why_not_measured(&self) -> Result<Option<String>, String> {
        let missing = missing::find(&self.question, self.db, self.config)
            .map_err(|error| self.explain(codemap_edits::Problem::Index(error)))?;
        Ok(missing.into_iter().find(|one| one.is_blind).map(|one| one.message))
    }

    fn find_notices(&self) -> Result<Notices, Problem> {
        let Self { question, db, config, gaps } = self;
        let missing = missing::find(question, db, config)?;
        let mut notices = Notices {
            not_measured: missing.iter().find(|one| one.is_blind).map(|one| one.message.clone()),
            messages: missing.into_iter().map(|one| one.message).collect(),
            left_out: uncertain::left_out(question, db)?,
        };
        let messages = &mut notices.messages;
        messages.extend(UnsafeLists::new(db, config).notices(question.recipe_id())?);
        messages.extend(unread::crowded_folder(question, db)?);
        messages.extend(unclear::exports(question, db)?);
        messages.extend(untied::uses(question, db)?);
        messages.extend(copied_imports::find(question, db)?);
        messages.extend(unmeasured::find(question, db)?);
        messages.extend(uncertain::open_loads(question, db)?);
        if question.recipe.is_none() {
            messages.extend(member_calls::find(db, question.sql)?);
        }
        messages.extend_from_slice(gaps);
        Ok(notices)
    }

    /// How many rows the limits of the recipe left out. `rows` are those that
    /// were shown, if they are at hand.
    pub fn cut_notice(&self, rows: Option<&[Row]>) -> Option<String> {
        cut::find(&self.question, self.db, rows)
    }
}

fn has_rows(db: &Connection, sql: &str) -> rusqlite::Result<bool> {
    db.prepare(sql)?.exists([])
}

fn texts(db: &Connection, sql: &str) -> rusqlite::Result<Vec<String>> {
    db.prepare(sql)?.query_map([], |row| row.get(0))?.collect()
}

/// `a, b, c and 2 more`
pub(crate) fn first_files(files: &[String]) -> String {
    const NAMED: usize = 3;
    let named = files.iter().take(NAMED).map(String::as_str).collect::<Vec<_>>().join(", ");
    match files.len().checked_sub(NAMED).filter(|more| *more > 0) {
        Some(more) => format!("{named} and {more} more"),
        None => named,
    }
}
