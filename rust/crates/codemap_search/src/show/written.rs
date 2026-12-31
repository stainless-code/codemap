//! A name that no symbol has can still be in the files: in a language that
//! Codemap doesn't read, behind a syntax error, or in `export { a as b }`.

use codemap_db::rusqlite::Connection;
use codemap_project::Config;
use codemap_text::js;

use super::mentions::is_spelled_out;
use super::{Answer, Lookup};
use crate::text::{self, Limit, Request};

impl Answer {
    /// Says where the name is, if that is all there is to say. `known_files` are
    /// those that Git lists, if somebody knows them already.
    pub fn explain<'a>(
        &mut self,
        lookup: &Lookup,
        config: &Config,
        db: &Connection,
        known_files: &dyn Fn() -> Option<&'a [String]>,
    ) {
        let Lookup::Name { name, kind: None, in_path: None } = lookup else { return };
        if !self.matches.is_empty() || self.note.is_some() {
            return;
        }
        let places = where_written(name, config, db, known_files());
        self.note = places.map(|places| format!("no symbol named \"{name}\", but {places}"));
    }
}

/// Where code has a name that no symbol has, and why nobody knows more. As in
/// `1 line of code has it: tool.py:1. Functions are unknown in .py files. …`
pub fn where_written(
    name: &str,
    config: &Config,
    db: &Connection,
    known_files: Option<&[String]>,
) -> Option<String> {
    const NAMED: usize = 3;
    if !is_spelled_out(name) {
        return None;
    }
    let request = Request {
        texts: vec![name.to_owned()],
        whole_word: true,
        limit: Limit::Most(NAMED),
        files: known_files.map(<[String]>::to_vec),
        may_have_no_files: true,
        skips_other: true,
        ..Request::default()
    };
    let found = text::search(config, Some(db), &request).ok()?;
    let (lines, hits) = (found.count.lines, &found.hits);
    if hits.is_empty() {
        return None;
    }
    let places: Vec<_> =
        hits.iter().map(|hit| format!("{}:{}", hit.file_path, hit.line_start)).collect();
    let has = if lines == 1 { "has" } else { "have" };
    let such_as = if lines > hits.len() { ", such as" } else { ":" };
    let mut sentences = vec![format!(
        "{} of code {has} it{such_as} {}.",
        js::counted(lines, "line"),
        places.join(", ")
    )];
    if !found.languages_without_functions.is_empty() {
        let languages = found.languages_without_functions.join(", ");
        sentences.push(format!("Functions are unknown in {languages} files."));
    }
    let is_shown = |path: &&String| hits.iter().any(|hit| hit.file_path == **path);
    for path in found.unparsed.iter().filter(is_shown) {
        sentences.push(format!("{path} has a syntax error, so its symbols are unknown."));
    }
    sentences.push(format!("See `codemap search -w '{name}'`."));
    Some(sentences.join(" "))
}
