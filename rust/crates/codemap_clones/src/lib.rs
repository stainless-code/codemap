//! Finds copied code: runs of tokens that a project has more than once.
//!
//! The tokens of each file are kept in the index by the hash of its content, so
//! that an update only reads the files that changed. The groups of copies are
//! always found anew, from the tokens of all files.

mod code;
mod groups;
mod hashes;
mod imports;
mod repeats;
mod suffixes;
mod whole_files;

use codemap_db::Insert;
use codemap_db::rusqlite::{self, Connection};
use codemap_text::CloneTokens;

use code::{Code, Section};
use groups::groups;
use repeats::{Candidates, Repeat};
use whole_files::whole_files;

/// The config knows no other mode.
const MODE: &str = "strict";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Found {
    pub groups: usize,
    pub instances: usize,
}

/// Keeps the tokens of a file. Files with the same content share them. One of
/// them may have an ending that doesn't fit, and then a parser gives up on it.
/// So the longest list counts, and not the last one.
pub fn store_tokens(
    db: &Connection,
    content_hash: &str,
    tokens: &CloneTokens,
) -> rusqlite::Result<()> {
    db.prepare_cached(
        "INSERT INTO clone_token_streams (content_hash, mode, token_count, tokens, lines)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE
         SET token_count = excluded.token_count, tokens = excluded.tokens, lines = excluded.lines
         WHERE excluded.token_count > token_count",
    )?
    .execute((content_hash, MODE, tokens.count, &tokens.tokens, &tokens.lines))?;
    Ok(())
}

/// Replaces the groups of copies in the index. `min_tokens` counts what stands in
/// the code, not where a part of it ends.
///
/// Call it when the files and their tokens are up to date.
pub fn find_copies(db: &Connection, min_tokens: u64) -> rusqlite::Result<Found> {
    db.execute(
        "DELETE FROM clone_token_streams
         WHERE content_hash NOT IN (SELECT content_hash FROM files)",
        [],
    )?;
    let (code, tokens) = Code::load(db)?;
    let min_tokens = u32::try_from(min_tokens).unwrap_or(u32::MAX);
    let sections = [Section::Code, Section::Imports]
        .map(|section| Candidates::of(&code, &tokens, section, min_tokens));
    let whole_files = whole_files(&code, &tokens, min_tokens);
    // What follows needs room too.
    drop(tokens);
    let [of_code, of_imports] = sections.map(|candidates| groups(&code, &candidates, min_tokens));
    let groups: Vec<Group> = of_code
        .into_iter()
        .map(|repeat| Group::of(repeat, false))
        .chain(whole_files)
        .chain(of_imports.into_iter().map(|repeat| Group::of(repeat, true)))
        .collect();
    let instances = instances(db, &code, &groups)?;
    db.execute_batch("DELETE FROM clone_instances; DELETE FROM clone_groups;")?;
    let columns = "id, mode, token_length, instance_count, is_imports";
    Insert::new(db, "clone_groups", columns)?.rows(
        &(1_i64..).zip(&groups).collect::<Vec<_>>(),
        |row, (id, group)| {
            let instances = codemap_text::count(group.copies.len());
            row.add(&[id, &MODE, &group.length, &instances, &group.is_imports])
        },
    )?;
    let columns = "group_id, file_path, line_start, line_end, token_start, token_length";
    Insert::new(db, "clone_instances", columns)?.rows(&instances, |row, copy| {
        let path = &code.files[copy.file].path;
        row.add(&[&copy.group, path, &copy.line_start, &copy.line_end])?;
        row.add(&[&copy.token_start, &copy.token_length])
    })?;
    Ok(Found { groups: groups.len(), instances: instances.len() })
}

struct Group {
    /// How long it is without markers. That of whole files has the imports too.
    length: u32,
    copies: Vec<Copied>,
    is_imports: bool,
}

struct Copied {
    /// The place among the tokens of all files.
    start: u32,
    /// Without markers.
    length: u32,
    /// The place of the last token, from the first one.
    last_token: u32,
}

impl Group {
    fn of(repeat: Repeat, is_imports: bool) -> Self {
        let Repeat { starts, length, last_token } = repeat;
        let copies = starts.into_iter().map(|start| Copied { start, length, last_token });
        Self { length, copies: copies.collect(), is_imports }
    }
}

struct Instance {
    group: i64,
    file: usize,
    token_start: u32,
    token_length: u32,
    last_token: u32,
    line_start: u32,
    line_end: u32,
}

fn instances(db: &Connection, code: &Code, groups: &[Group]) -> rusqlite::Result<Vec<Instance>> {
    let mut instances = Vec::new();
    for (id, group) in (1..).zip(groups) {
        for &Copied { start, length, last_token } in &group.copies {
            let file = code.file_at(start);
            let token_start = start - code.files[file].start;
            instances.push(Instance {
                group: id,
                file,
                token_start,
                token_length: length,
                last_token: token_start + last_token,
                line_start: 0,
                line_end: 0,
            });
        }
    }
    let mut by_file: Vec<&mut Instance> = instances.iter_mut().collect();
    by_file.sort_by_key(|copy| copy.file);
    for copies in by_file.chunk_by_mut(|a, b| a.file == b.file) {
        let lines = code.lines(db, copies[0].file)?;
        for copy in copies {
            copy.line_start = lines[copy.token_start as usize];
            copy.line_end = lines[copy.last_token as usize];
        }
    }
    Ok(instances)
}
