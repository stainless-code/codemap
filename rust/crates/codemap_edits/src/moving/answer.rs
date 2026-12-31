//! What a move changed, or would change.

use schemars::JsonSchema;
use serde::Serialize;

use crate::answer::{Conflict, Mode};

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "MoveAnswer")]
pub struct MoveAnswer {
    pub mode: Mode,
    pub applied: bool,
    pub moved: Vec<MovedFile>,
    /// Imports that lead to the same files as before. All paths here are those
    /// after the move, in a dry run too.
    pub changed: Vec<ChangedName>,
    /// Places that may need a change, and that codemap left alone.
    pub left_alone: Vec<LeftAlone>,
    /// Why nothing was written: files that changed in the meantime.
    pub conflicts: Vec<Conflict>,
    pub summary: MoveSummary,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, JsonSchema, Serialize)]
pub struct MovedFile {
    pub from: String,
    pub to: String,
    /// What moves from the one file to the other. Nothing if the file itself moves.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, JsonSchema, Serialize)]
pub struct ChangedName {
    pub file_path: String,
    pub line_start: u32,
    /// Empty for what is new there.
    pub before: String,
    /// Empty for what is gone.
    pub after: String,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, JsonSchema, Serialize)]
pub struct LeftAlone {
    pub file_path: String,
    pub line_start: u32,
    /// What stands there.
    pub text: String,
    pub reason: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, JsonSchema, Serialize)]
pub struct MoveSummary {
    pub files_moved: usize,
    pub symbols_moved: usize,
    /// Files with a changed import, also those that moved.
    pub files_changed: usize,
    pub names_changed: usize,
    pub left_alone: usize,
    pub conflicts: usize,
}
