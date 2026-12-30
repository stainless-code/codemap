//! An index that holds only what the first questions need.

use codemap_project::Refusal;
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};

/// The files that an answer needs, instead of the whole project.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Part {
    pub files: Vec<String>,
    /// What the question asked for. An answer says so.
    pub anchors: Vec<String>,
    /// All files of the project, as `codemap_project::find_files` finds them.
    pub project: FxHashSet<String>,
}

/// Chooses the files for a question, or nothing if it needs all. This reads much
/// of the project, so it only runs without a complete index.
pub type Choose<'a> = &'a dyn Fn() -> Result<Option<Part>, Refusal>;
