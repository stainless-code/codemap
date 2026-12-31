//! Calls and uses that a list by name can't have, because they stand in a file
//! of which codemap reads only the imports.

use codemap_db::rusqlite::Connection;
use codemap_impact::Problem;
use codemap_project::Config;
use codemap_search::text::{Limit, Request, search};
use codemap_text::js;

use super::texts;
use crate::Question;

const FILES: &str = "SELECT path FROM import_only_files ORDER BY path";

pub(super) fn find(
    question: &Question,
    db: &Connection,
    config: &Config,
) -> Result<Option<String>, Problem> {
    let (name, behind) = match question.bundled_id() {
        "find-call-sites" => (question.text("callee"), r"\s*(?:\?\.\s*)?\("),
        "find-references" => (question.text("name"), r"(?![\w$])"),
        _ => return Ok(None),
    };
    let mut files = texts(db, FILES)?;
    files.retain(|path| {
        path.starts_with(question.text("path_prefix"))
            && question.files.is_none_or(|given| given.contains(path))
    });
    if name.is_empty() || files.is_empty() {
        return Ok(None);
    }
    let request = Request {
        texts: vec![format!(r"(?<![\w$]){}{behind}", escaped(name))],
        regex: true,
        limit: Limit::Most(1),
        files: Some(files),
        may_have_no_files: true,
        bounds: question.search_bounds.cloned(),
        ..Request::default()
    };
    let answer = search(config, None, &request)?;
    let (Some(first), count) = (answer.hits.first(), answer.count) else { return Ok(None) };
    let (lines, have, are) =
        if count.lines == 1 { ("line", "has", "isn't") } else { ("lines", "have", "aren't") };
    let files = if count.files == 1 { "file" } else { "files" };
    Ok(Some(format!(
        "{} {lines} in {} {files} {have} `{name}` too and {are} in this list, first {}:{}. Codemap reads only the imports of .svelte, .astro and .mdx files, and of a .vue file that it can't read as a whole. `codemap search -w {name}` finds the rest.",
        js::with_commas(count.lines),
        js::with_commas(count.files),
        first.file_path,
        first.line_start,
    )))
}

/// For a regular expression of JavaScript.
fn escaped(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for character in name.chars() {
        if r"\^$.*+?()[]{}|/".contains(character) {
            out.push('\\');
        }
        out.push(character);
    }
    out
}
