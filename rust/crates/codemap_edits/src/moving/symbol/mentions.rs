//! Texts that name a symbol together with its old file, such as
//! `src/a.ts#parsePrice` in a guide.

use std::path::Path;

use codemap_modules::paths::name_of;
use codemap_project::Config;
use codemap_search::files;
use codemap_text::{count, js};
use rayon::prelude::*;

use super::super::answer::LeftAlone;
use super::super::mentions::{BIGGEST, is_text, is_written_by_a_tool};
use super::plan::Plan;
use crate::Problem;

/// `known` are the places that are listed already, by file and line.
pub(super) fn find(
    config: &Config,
    root: &Path,
    plan: &Plan,
    known: &[LeftAlone],
) -> Result<Vec<LeftAlone>, Problem> {
    let files = files::list(config, None)?;
    let look_into = |bytes: &mut Vec<u8>, path: &String| -> Vec<LeftAlone> {
        if files::read(root, path, BIGGEST, bytes).is_err() {
            return Vec::new();
        }
        // Everybody has looked at the imports in code.
        let name = if is_text(path) { name_of(&plan.from) } else { &plan.from };
        let text = String::from_utf8_lossy(bytes);
        if !text.contains(name) {
            return Vec::new();
        }
        let lines = text.split('\n').enumerate();
        let named = lines.filter_map(|(at, line)| {
            let symbol = plan.symbols.iter().find(|symbol| has_word(line, symbol))?;
            has_word(line, name).then(|| LeftAlone {
                file_path: path.clone(),
                line_start: count(at) + 1,
                text: shorten(js::trim(line)),
                reason: format!("{symbol} is in {} now", plan.to),
            })
        });
        named.collect()
    };
    let is_known = |it: &LeftAlone| {
        known
            .iter()
            .any(|other| other.file_path == it.file_path && other.line_start == it.line_start)
    };
    Ok(files
        .par_iter()
        .filter(|path| **path != plan.from && !is_written_by_a_tool(path))
        .map_init(Vec::new, look_into)
        .flatten()
        .filter(|it| !is_known(it))
        .collect())
}

fn shorten(line: &str) -> String {
    const MOST: usize = 100;
    match line.char_indices().nth(MOST) {
        Some((end, _)) => format!("{}…", &line[..end]),
        None => line.to_owned(),
    }
}

/// Not as a part of a longer name.
pub(super) fn has_word(text: &str, word: &str) -> bool {
    let is_part = |c: char| c.is_alphanumeric() || matches!(c, '_' | '$');
    text.match_indices(word).any(|(at, _)| {
        !text[..at].ends_with(is_part) && !text[at + word.len()..].starts_with(is_part)
    })
}
