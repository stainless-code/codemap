use codemap_db::rusqlite::Connection;
use codemap_impact::{Doubt, UnusedLists};
use codemap_project::Config;

use crate::tables;

/// The rules of the lists of unused code, for `impact`.
#[derive(Debug)]
pub struct RulesOfLists<'a>(pub &'a Config);

impl UnusedLists for RulesOfLists<'_> {
    fn doubt(&self, db: &Connection, file: &str, name: &str) -> Result<Option<Doubt>, String> {
        tables::uncertain_use(db, self.0, file, name)
    }
}
