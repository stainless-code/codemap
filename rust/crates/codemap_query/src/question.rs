use std::cell::OnceCell;
use std::collections::BTreeSet;
use std::fmt;

use codemap_answers::{Row, Rows, errors, objects_to_table, sql};
use codemap_db::rusqlite::Connection;
use codemap_db::rusqlite::types::Value;
use codemap_edits::{For, fill_rows, is_filled};
use codemap_project::Config;
use codemap_recipes::Recipe;
use codemap_search::text::{Bounds, Request};
use codemap_text::js;
use rustc_hash::FxHashSet;

use crate::changed::touches;
use crate::notices::uncertain;
use crate::tables;

/// SQL that a person or an agent wrote, or a recipe.
#[derive(Clone, Copy, Debug, Default)]
pub struct Question<'a> {
    pub sql: &'a str,
    pub recipe: Option<&'a Recipe>,
    /// The values of the parameters of the recipe.
    pub values: &'a [Value],
    /// Other SQL for the rows, and its values, with more columns than the recipe has. The tables
    /// and the notices are still those of the recipe.
    pub rows_sql: Option<(&'a str, &'a [Value])>,
    /// Only rows about these files.
    pub changed_files: Option<&'a FxHashSet<String>>,
    /// What to look for in the files, for the table `hits`. A recipe has it in
    /// its parameters.
    pub search: Option<&'a Request>,
    /// How far that search may go, on a server.
    pub search_bounds: Option<&'a Bounds>,
    /// How large the answer may be, on a server.
    pub most_megabytes: Option<usize>,
    /// All files that there are, if Git can't list them: the folder of an old
    /// commit is no repository.
    pub files: Option<&'a [String]>,
    /// A folder without a file to search is a gap, and no mistake.
    pub may_have_no_files: bool,
    /// Set for the index of an old commit, whose folder lacks most files.
    pub texts: Option<&'a dyn Texts>,
}

/// Where the text of files comes from that aren't on the disk.
pub trait Texts: fmt::Debug {
    /// Writes these files into the folder of the index. Without all of them,
    /// an answer would lack rows.
    fn write(&self, paths: &[&str]) -> Result<(), String>;
}

/// A question to one index, with the tables that it needs.
#[derive(Debug)]
pub struct Prepared<'a> {
    pub(crate) question: Question<'a>,
    pub(crate) db: &'a Connection,
    pub(crate) config: &'a Config,
    pub(crate) gaps: Vec<String>,
    /// For a list of unused things: the rows with everything that is uncertain,
    /// and without a limit.
    pub(crate) judged: OnceCell<Option<Rows>>,
    /// How many edits there are without a limit.
    pub(crate) edits: OnceCell<usize>,
}

impl<'a> Question<'a> {
    /// Fills the tables that exist only for one query. `db` is the index of the
    /// project that `config` describes.
    pub fn prepare(self, db: &'a Connection, config: &'a Config) -> Result<Prepared<'a>, String> {
        let gaps = tables::add_all(&self, db, config)?;
        Ok(Prepared {
            question: self,
            db,
            config,
            gaps,
            judged: OnceCell::new(),
            edits: OnceCell::new(),
        })
    }

    /// Whether it reads files that the index doesn't have. At an old commit,
    /// they have to be written first.
    pub fn reads_all_files(&self) -> bool {
        sql::reads(self.sql, "file_mentions")
            || sql::reads(self.sql, "uncertain_uses")
            || sql::reads(self.sql, "env_file_variables")
            || sql::reads(self.sql, "hits")
    }

    /// The value of a parameter.
    pub(crate) fn value(&self, name: &str) -> Option<&'a Value> {
        let params = self.recipe?.params();
        self.values.get(params.iter().position(|param| param.name == name)?)
    }

    pub(crate) fn text(&self, name: &str) -> &'a str {
        match self.value(name) {
            Some(Value::Text(text)) => text,
            _ => "",
        }
    }

    /// How many rows somebody wants, if not all.
    pub(crate) fn row_limit(&self) -> Option<usize> {
        match self.value("row_limit") {
            Some(Value::Integer(limit)) => usize::try_from(*limit).ok(),
            _ => None,
        }
    }

    /// The values, with all rows.
    pub(crate) fn without_row_limit(&self) -> Vec<Value> {
        let params = self.recipe.map_or_default(Recipe::params);
        let lifted = params.iter().zip(self.values).map(|(param, value)| match &*param.name {
            "row_limit" => Value::Integer(-1),
            _ => value.clone(),
        });
        lifted.collect()
    }

    /// The id of the recipe, or `""`.
    pub(crate) fn recipe_id(&self) -> &'a str {
        self.recipe.map_or("", |recipe| &recipe.id)
    }

    /// The id of a recipe that came with codemap, or `""`.
    pub(crate) fn bundled_id(&self) -> &'a str {
        self.recipe.filter(|recipe| !recipe.is_own).map_or("", |recipe| &recipe.id)
    }
}

impl<'a> Prepared<'a> {
    pub const fn db(&self) -> &'a Connection {
        self.db
    }

    /// What a search of the text left out, in sentences.
    pub fn gaps(&self) -> &[String] {
        &self.gaps
    }

    /// For somebody who keeps only the rows about these files.
    #[must_use]
    pub fn only(mut self, files: &'a FxHashSet<String>) -> Self {
        self.question.changed_files = Some(files);
        self
    }

    pub fn rows(&self) -> Result<Found, String> {
        let Self { question, db, config, .. } = self;
        sql::check(question.sql)?;
        let id = question.bundled_id();
        // What an edit says can depend on the others, so they are cut at the end.
        let without_limit = is_filled(id, question.values).then(|| question.without_row_limit());
        let question =
            &Question { values: without_limit.as_deref().unwrap_or(question.values), ..*question };
        let (sql, values) = question.rows_sql.unwrap_or((question.sql, question.values));
        let mut rows = match self.judged()? {
            Some(judged) => uncertain::certain_rows(question, judged),
            None => tables::views::read(db, sql, values, question.most_megabytes)
                .map_err(|error| errors::explain(&error, db, sql, question.recipe.is_none()))?,
        };
        if let Some(files) = question.changed_files {
            let is_touched = touches(&rows.columns, files);
            rows.rows.retain(|row| is_touched(row));
        }
        if without_limit.is_none() {
            return Ok(Found::Rows(rows));
        }
        let rows = rows.to_objects();
        let reader = match question.texts {
            Some(texts) => {
                let paths = rows.iter().filter_map(|row| row.get("file_path")?.as_str());
                let paths: BTreeSet<&str> = paths.collect();
                texts.write(&Vec::from_iter(paths))?;
                For::OldCommit
            }
            None => For::Reading,
        };
        let mut rows = fill_rows(db, config, id, question.values, rows, reader)
            .map_err(|problem| self.explain(problem))?;
        self.edits.get_or_init(|| rows.len());
        rows.truncate(self.question.row_limit().unwrap_or(usize::MAX));
        Ok(Found::Edits(rows))
    }

    /// How many edits there are without a limit, for a recipe that makes some.
    pub(crate) fn count_edits(&self) -> Result<Option<usize>, String> {
        if is_filled(self.question.bundled_id(), self.question.values) && self.edits.get().is_none()
        {
            self.rows()?;
        }
        Ok(self.edits.get().copied())
    }

    /// One read gives the rows, how many the limit cuts, and what is left out.
    pub(crate) fn judged(&self) -> Result<Option<&Rows>, String> {
        if let Some(known) = self.judged.get() {
            return Ok(known.as_ref());
        }
        let judged = uncertain::judged_rows(&self.question, self.db).map_err(|error| {
            errors::explain(&error, self.db, self.question.sql, self.question.recipe.is_none())
        })?;
        Ok(self.judged.get_or_init(|| judged).as_ref())
    }

    pub(crate) fn explain(&self, problem: codemap_edits::Problem) -> String {
        let Question { sql, recipe, .. } = self.question;
        match problem {
            codemap_edits::Problem::Refused(reason) => reason,
            codemap_edits::Problem::Index(error) => {
                errors::explain(&error, self.db, sql, recipe.is_none())
            }
        }
    }
}

/// The rows of an answer.
#[derive(Clone, Debug)]
pub enum Found {
    Rows(Rows),
    /// They don't all have the same columns.
    Edits(Vec<Row>),
}

impl Found {
    pub fn len(&self) -> usize {
        match self {
            Self::Rows(rows) => rows.rows.len(),
            Self::Edits(rows) => rows.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Whether the rows say themselves what to do with them.
    pub fn has_actions(&self) -> bool {
        match self {
            Self::Rows(rows) => rows.columns.iter().any(|column| column == "actions"),
            Self::Edits(rows) => rows.iter().all(|row| row.contains_key("actions")),
        }
    }

    pub fn into_objects(self) -> Vec<Row> {
        match self {
            Self::Rows(rows) => rows.to_objects(),
            Self::Edits(rows) => rows,
        }
    }

    pub fn to_json(&self) -> String {
        match self {
            Self::Rows(rows) => rows.to_json(),
            Self::Edits(rows) => js::stringify(rows),
        }
    }

    pub fn to_table(&self, has_colors: bool) -> String {
        match self {
            Self::Rows(rows) => rows.to_table(has_colors),
            Self::Edits(rows) if rows.is_empty() => "(no results)".to_owned(),
            Self::Edits(rows) => objects_to_table(rows, has_colors),
        }
    }
}
