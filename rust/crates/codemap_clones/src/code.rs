use std::ops::Range;

use codemap_db::rusqlite::{self, Connection};
use codemap_text::{count, js};
use rustc_hash::FxHashMap;

use crate::MODE;

/// The tokens of all files, one after the other, with a number for each text.
pub(crate) struct Code {
    pub(crate) tokens: Vec<u32>,
    /// In the order of `sort()` in JavaScript.
    pub(crate) files: Vec<File>,
    texts: Texts,
}

pub(crate) struct File {
    pub(crate) path: String,
    content_hash: String,
    /// The place of its first token.
    pub(crate) start: u32,
}

#[derive(Default)]
struct Texts {
    numbers: FxHashMap<Box<str>, u32>,
    is_marker: Vec<bool>,
}

/// The end of a node.
const END: &str = "/";

impl Texts {
    fn number(&mut self, text: &str) -> u32 {
        if let Some(&number) = self.numbers.get(text) {
            return number;
        }
        let number = count(self.numbers.len());
        self.numbers.insert(text.into(), number);
        self.is_marker.push(text == END || text == "hole" || text.starts_with("f:"));
        number
    }
}

impl Code {
    pub(crate) fn load(db: &Connection) -> rusqlite::Result<Self> {
        let mut files: Vec<File> = db
            .prepare(
                "SELECT path, content_hash FROM files
                 WHERE content_hash IN (SELECT content_hash FROM clone_token_streams WHERE mode = ?)",
            )?
            .query_map([MODE], |row| {
                Ok(File { path: row.get(0)?, content_hash: row.get(1)?, start: 0 })
            })?
            .collect::<Result<_, _>>()?;
        files.sort_by(|a, b| js::compare(&a.path, &b.path));
        let count_all = "SELECT coalesce(sum(token_count), 0) FROM files
             JOIN clone_token_streams USING (content_hash) WHERE mode = ?";
        let mut tokens = Vec::with_capacity(
            db.query_row(count_all, [MODE], |row| row.get::<_, u32>(0))? as usize,
        );
        let mut texts = Texts::default();
        let mut stored = db.prepare(
            "SELECT tokens FROM clone_token_streams WHERE content_hash = ? AND mode = ?",
        )?;
        for file in &mut files {
            file.start = count(tokens.len());
            stored.query_row([&file.content_hash, MODE], |row| {
                // No token has a quote in it, see `codemap_js`.
                let quoted = row.get_ref(0)?.as_str()?.split('"').skip(1).step_by(2);
                tokens.extend(quoted.map(|text| texts.number(text)));
                Ok(())
            })?;
        }
        Ok(Self { tokens, files, texts })
    }

    /// How many texts there are.
    pub(crate) fn numbers(&self) -> u32 {
        count(self.texts.is_marker.len())
    }

    /// Whether a token only says where a part of the code starts or ends.
    pub(crate) fn is_marker(&self, token: u32) -> bool {
        self.texts.is_marker[token as usize]
    }

    pub(crate) fn is_end(&self, token: u32) -> bool {
        self.texts.numbers.get(END) == Some(&token)
    }

    pub(crate) fn file_at(&self, token: u32) -> usize {
        self.files.partition_point(|file| file.start <= token) - 1
    }

    pub(crate) fn tokens_of(&self, file: usize) -> Range<usize> {
        let end = self.files.get(file + 1).map_or(self.tokens.len(), |next| next.start as usize);
        self.files[file].start as usize..end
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
