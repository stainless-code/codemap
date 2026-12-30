use std::fmt;

use codemap_text::locale_compare;
use rusqlite::Row;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// A line of a file, written `src/save.ts:3`.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Deserialize, JsonSchema, Serialize)]
pub struct Place {
    pub file_path: String,
    pub line_start: u32,
}

impl Place {
    /// From two columns, the first of which is `column`.
    pub(crate) fn read(row: &Row, column: usize) -> rusqlite::Result<Self> {
        Ok(Self { file_path: row.get(column)?, line_start: row.get(column + 1)? })
    }

    pub(crate) fn compare(&self, other: &Self) -> std::cmp::Ordering {
        locale_compare(&self.file_path, &other.file_path)
            .then(self.line_start.cmp(&other.line_start))
    }
}

impl fmt::Display for Place {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}:{}", self.file_path, self.line_start)
    }
}
