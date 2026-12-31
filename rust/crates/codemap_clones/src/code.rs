use std::iter;
use std::ops::Range;

use codemap_db::rusqlite::{self, Connection};
use codemap_text::{count, js};
use rayon::prelude::*;
use rustc_hash::FxHashMap;

use crate::{MODE, imports};

/// So many tokens are read at once, because their texts take much more memory
/// than their numbers.
const AT_ONCE: u32 = 2_000_000;

/// The end of a node.
pub(crate) const END: &str = "/";

/// Whether a token only says where a part of the code starts or ends.
pub(crate) fn is_marker(text: &str) -> bool {
    text == END || text == "hole" || text.starts_with("f:")
}

/// The files of a project, and the tokens in them. Each text has a number.
pub(crate) struct Code {
    /// In the order of `sort()` in JavaScript.
    pub(crate) files: Vec<File>,
    numbers: FxHashMap<Box<str>, u32>,
    is_marker: Vec<bool>,
}

pub(crate) struct File {
    pub(crate) path: String,
    content_hash: String,
    /// The place of its first token among those of all files.
    pub(crate) start: u32,
    pub(crate) end: u32,
    /// The parts that are only a list of imports, from the start of the file.
    imports: Vec<Range<u32>>,
}

/// Copies are looked for in each of them on its own. So none starts among the
/// imports and goes on into the code.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Section {
    Code,
    Imports,
}

impl File {
    /// The parts of the file that belong to a section, among the tokens of all
    /// files.
    pub(crate) fn parts(&self, section: Section) -> Vec<Range<usize>> {
        let place = |at: u32| (self.start + at) as usize;
        match section {
            Section::Imports => {
                self.imports.iter().map(|list| place(list.start)..place(list.end)).collect()
            }
            Section::Code => {
                let starts = iter::once(0).chain(self.imports.iter().map(|list| list.end));
                let ends = self.imports.iter().map(|list| list.start);
                starts
                    .zip(ends.chain([self.end - self.start]))
                    .map(|(start, end)| place(start)..place(end))
                    .filter(|part| !part.is_empty())
                    .collect()
            }
        }
    }
}

impl Code {
    /// Gives the tokens of all files too, one file after the other. They take the
    /// most memory by far, so nobody should keep them for long.
    pub(crate) fn load(db: &Connection) -> rusqlite::Result<(Self, Vec<u32>)> {
        let mut files: Vec<File> = db
            .prepare(
                "SELECT path, content_hash, token_count
                 FROM files JOIN clone_token_streams USING (content_hash) WHERE mode = ?",
            )?
            .query_map([MODE], |row| {
                Ok(File {
                    path: row.get(0)?,
                    content_hash: row.get(1)?,
                    start: 0,
                    end: row.get(2)?,
                    imports: Vec::new(),
                })
            })?
            .collect::<Result<_, _>>()?;
        files.sort_by(|a, b| js::compare(&a.path, &b.path));
        let mut all = 0;
        for file in &mut files {
            file.start = all;
            all += file.end;
            file.end = all;
        }

        let mut code = Self { files, numbers: FxHashMap::default(), is_marker: Vec::new() };
        let mut tokens = Vec::with_capacity(all as usize);
        let mut stored = db.prepare(
            "SELECT tokens FROM clone_token_streams WHERE content_hash = ? AND mode = ?",
        )?;
        let mut next = 0;
        while next < code.files.len() {
            let limit = code.files[next].start.saturating_add(AT_ONCE);
            let first = next;
            next = code.files.partition_point(|file| file.start < limit);
            let lists: Vec<String> = code.files[first..next]
                .iter()
                .map(|file| stored.query_row([&file.content_hash, MODE], |row| row.get(0)))
                .collect::<Result<_, _>>()?;
            let read: Vec<OfFile> = lists.par_iter().map(|list| OfFile::read(list)).collect();
            for (file, index) in read.into_iter().zip(first..) {
                code.files[index].imports = file.imports;
                let numbers: Vec<u32> =
                    file.texts.into_iter().map(|text| code.number(text)).collect();
                tokens.extend(file.tokens.into_iter().map(|token| numbers[token as usize]));
            }
        }
        Ok((code, tokens))
    }

    fn number(&mut self, text: &str) -> u32 {
        if let Some(&number) = self.numbers.get(text) {
            return number;
        }
        let number = self.texts();
        self.numbers.insert(text.into(), number);
        self.is_marker.push(is_marker(text));
        number
    }

    /// How many texts there are.
    pub(crate) fn texts(&self) -> u32 {
        count(self.is_marker.len())
    }

    /// Whether a token only says where a part of the code starts or ends.
    pub(crate) fn is_marker(&self, token: u32) -> bool {
        self.is_marker[token as usize]
    }

    pub(crate) fn is_end(&self, token: u32) -> bool {
        self.numbers.get(END) == Some(&token)
    }

    pub(crate) fn file_at(&self, token: u32) -> usize {
        self.files.partition_point(|file| file.end <= token)
    }

    /// The line of each token.
    pub(crate) fn lines(&self, db: &Connection, file: usize) -> rusqlite::Result<Vec<u32>> {
        db.prepare_cached(
            "SELECT lines FROM clone_token_streams WHERE content_hash = ? AND mode = ?",
        )?
        .query_row([&self.files[file].content_hash, MODE], |row| {
            let lines = row.get_ref(0)?.as_str()?.trim_matches(['[', ']']);
            Ok(lines.split(',').map(|line| line.parse().unwrap_or(0)).collect())
        })
    }
}

/// The tokens of one file, by the place of their text in `texts`.
struct OfFile<'a> {
    texts: Vec<&'a str>,
    tokens: Vec<u32>,
    imports: Vec<Range<u32>>,
}

impl<'a> OfFile<'a> {
    fn read(list: &'a str) -> Self {
        let mut numbers: FxHashMap<&str, u32> = FxHashMap::default();
        let mut texts = Vec::new();
        // No token has a quote in it, see `codemap_js`.
        let tokens = list.split('"').skip(1).step_by(2).map(|text| {
            *numbers.entry(text).or_insert_with(|| {
                texts.push(text);
                count(texts.len() - 1)
            })
        });
        let tokens: Vec<u32> = tokens.collect();
        Self { imports: imports::lists(&texts, &tokens), texts, tokens }
    }
}
