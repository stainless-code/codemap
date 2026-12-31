//! Changes the code of a project: `apply` and `rename`.
//!
//! This is the only part of codemap that writes into files of other people.

mod answer;
mod apply;
mod ask;
mod commit;
mod evidence;
mod imports;
mod line_edits;
mod migrate;
mod module_names;
mod moving;
mod recipe;
mod rename;
mod replace;
mod rows;
mod sources;
mod target;
mod unexport;
mod until_empty;

pub use answer::{Answer, ChangedFile, Conflict, Mode, Place, Reason, StoppedBy, Summary};
pub use apply::{apply_rows, with_edits};
pub use commit::{commit, commit_move};
pub use evidence::evidence_hash;
pub use imports::For;
pub use line_edits::{Claim, Refused, claim, occurrences};
pub use moving::{
    ChangedName, LeftAlone, MoveAnswer, MoveRequest, MoveSummary, MovedFile, move_files,
};
pub use recipe::{
    Consent, Recipe, Request, apply_recipe, fill_rows, preview_recipe, rename_refusal,
};
pub use rows::{Row, read_rows};
pub use until_empty::apply_until_empty;

use std::fmt;

/// The recipes whose rows are completed with what stands in the files.
pub const FILLED_RECIPES: [&str; 3] = [imports::RECIPES[0], imports::RECIPES[1], unexport::RECIPE];

/// Why there is no answer.
#[derive(Debug)]
pub enum Problem {
    /// A sentence for the person who runs codemap.
    Refused(String),
    Index(rusqlite::Error),
}

impl Problem {
    /// The same under the name of the command that somebody ran.
    fn of_command(self, own: &str, name: &str) -> Self {
        match self {
            Self::Refused(why) => Self::Refused(why.replacen(own, name, 1)),
            Self::Index(error) => Self::Index(error),
        }
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Refused(message) => formatter.write_str(message),
            Self::Index(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for Problem {}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        Self::Index(error)
    }
}

impl From<codemap_project::Refusal> for Problem {
    fn from(refusal: codemap_project::Refusal) -> Self {
        Self::Refused(refusal.0)
    }
}
