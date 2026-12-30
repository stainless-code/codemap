//! A name that no symbol has can still be in the files: in a language that
//! Codemap doesn't read, behind a syntax error, or in `export { a as b }`.

use codemap_db::rusqlite::Connection;
use codemap_project::Config;
use codemap_text::js;

use super::mentions::is_spelled_out;
use super::{Answer, Lookup};
use crate::text::{self, Limit, Request, Section};

impl Answer {
    /// Says where the name is, if that is all there is to say.
    pub fn explain(&mut self, lookup: &Lookup, config: &Config, db: &Connection) {
        const NAMED: usize = 3;
        let Lookup::Name { name, kind: None, in_path: None } = lookup else { return };
        if !self.matches.is_empty() || self.note.is_some() || !is_spelled_out(name) {
            return;
        }
        let request = Request {
            texts: vec![name.clone()],
            whole_word: true,
            limit: Limit::Most(NAMED),
            ..Request::default()
        };
        let Ok(found) = text::search(config, Some(db), &request) else { return };
        // A name in prose or in a report says little.
        let is_code = |section: Section| section != Section::Other;
        let lines: usize = found
            .sections
            .iter()
            .filter(|one| is_code(one.section))
            .map(|one| one.count.lines)
            .sum();
        let hits: Vec<_> = found.hits.iter().filter(|hit| is_code(hit.section)).collect();
        if hits.is_empty() {
            return;
        }
        let places: Vec<_> =
            hits.iter().map(|hit| format!("{}:{}", hit.file_path, hit.line_start)).collect();
        let has = if lines == 1 { "has" } else { "have" };
        let such_as = if lines > hits.len() { ", such as" } else { ":" };
        let mut sentences = vec![format!(
            "no symbol named \"{name}\", but {} of code {has} it{such_as} {}.",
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
        self.note = Some(sentences.join(" "));
    }
}
