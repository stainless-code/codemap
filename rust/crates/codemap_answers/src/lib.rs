//! What every answer needs: SQL on the index, texts for what went wrong, and
//! rows as a table or as JSON. For commands and for servers.

pub mod errors;
mod rows;
pub mod sql;
mod table;

use schemars::JsonSchema;
use serde::Serialize;

pub use rows::{Row, RowSchema, Rows, objects_to_table};

/// For [`VersionAnswer::answer_format`], where the rule is.
pub const ANSWER_FORMAT: u32 = 1;

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct VersionAnswer {
    /// Of codemap.
    pub version: &'static str,
    /// The version of the JSON that codemap prints: `codemap version --json` has
    /// it. It goes up when a field that an answer had is gone, has another name or
    /// another type. New fields and new values don't change it, so ignore what you
    /// don't know.
    pub answer_format: u32,
}

/// Why there is no answer.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct ErrorAnswer {
    pub error: String,
}
