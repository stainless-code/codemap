//! Changes in one file, as rows. A row is about one line.

use std::ops::Range;

use codemap_js::Source;
use codemap_text::count;
use serde_json::{Value, json};

use crate::rows::Row;

pub(super) struct Edits<'s, 'a> {
    source: &'s Source<'a>,
    all: Vec<(Range<usize>, String)>,
}

impl<'s, 'a> Edits<'s, 'a> {
    pub(super) const fn new(source: &'s Source<'a>) -> Self {
        Self { source, all: Vec::new() }
    }

    pub(super) const fn text(&self) -> &'a str {
        self.source.text
    }

    pub(super) fn line(&self, at: usize) -> u32 {
        self.source.lines.line(count(at))
    }

    /// `place` is on one line.
    pub(super) fn replace(&mut self, place: Range<usize>, after: String) {
        self.all.push((place, after));
    }

    /// Lines that lose everything stay as empty ones, as with `unused-imports`.
    pub(super) fn remove(&mut self, place: Range<usize>) {
        let mut start = place.start;
        for line in self.source.text[place].split('\n') {
            let end = start + line.strip_suffix('\r').unwrap_or(line).len();
            if end > start {
                self.all.push((start..end, String::new()));
            }
            start += line.len() + 1;
        }
    }

    pub(super) fn rows(mut self, file: &str) -> Vec<Row> {
        self.all.sort_by_key(|(place, _)| place.start);
        let to_row = |(place, after): (Range<usize>, String)| {
            let position = self.source.lines.position(count(place.start));
            let row = json!({
                "file_path": file,
                "line_start": position.line,
                "line_end": position.line,
                "before_pattern": &self.source.text[place],
                "after_pattern": after,
                "location_kind": "import",
                "chain_depth": 0,
                "column_start": position.column,
            });
            if let Value::Object(row) = row { Some(row) } else { None }
        };
        self.all.into_iter().filter_map(to_row).collect()
    }
}
