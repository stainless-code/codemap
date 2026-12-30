use codemap_answers::{Rows, errors, sql};
use codemap_db::rusqlite::Connection;
use codemap_db::rusqlite::types::Value;
use codemap_project::Config;
use codemap_recipes::Recipe;
use rustc_hash::FxHashSet;

use crate::changed::touches;
use crate::tables::{add_tables, message};

/// SQL that a person or an agent wrote, or a recipe.
#[derive(Clone, Copy)]
pub struct Question<'a> {
    pub sql: &'a str,
    pub recipe: Option<&'a Recipe>,
    /// The values of the parameters of the recipe.
    pub values: &'a [Value],
    /// Only rows about these files.
    pub changed_files: Option<&'a FxHashSet<String>>,
}

impl Question<'_> {
    pub fn rows(&self, db: &Connection, config: &Config) -> Result<Rows, String> {
        sql::check(self.sql)?;
        add_tables(db, config, self.sql).map_err(|problem| message(&problem))?;
        let mut rows = Rows::read(db, self.sql, self.values)
            .map_err(|error| errors::explain(&error, db, self.sql, self.recipe.is_none()))?;
        if let Some(files) = self.changed_files {
            let is_touched = touches(&rows.columns, files);
            rows.rows.retain(|row| is_touched(row));
        }
        Ok(rows)
    }
}
