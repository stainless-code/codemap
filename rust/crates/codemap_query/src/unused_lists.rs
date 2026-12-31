use codemap_db::rusqlite::Connection;
use codemap_impact::{Doubt, UnusedLists};
use codemap_mentions::{Marked, find_go_marks};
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

/// The first place that names a file of Python, or its module, so that a tool may load it:
/// `hooks:` in a `mkdocs.yml`, `extensions` in the `conf.py` of Sphinx.
pub fn who_names_file(
    db: &Connection,
    config: &Config,
    file: &str,
) -> Result<Option<String>, String> {
    tables::who_names_file(db, config, file)
}

/// `//export add` or `//go:linkname add` in the file of the function itself. `config` is
/// the one of the commit that still has it.
pub fn is_marked_for_others(config: &Config, file: &str, name: &str) -> Result<bool, String> {
    let marks = find_go_marks(config, Some(&[file.to_owned()])).map_err(|refusal| refusal.0)?;
    Ok(marks.iter().any(|mark| matches!(&mark.what, Marked::InFile(marked) if marked == name)))
}
