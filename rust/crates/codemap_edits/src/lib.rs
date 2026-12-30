//! Changes the code of a project: `apply` and `rename`.
//!
//! This is the only part of codemap that writes into files of other people.

mod answer;
mod apply;
mod evidence;
mod line_edits;
mod replace;
mod rows;
mod target;

pub use answer::{Answer, ChangedFile, Conflict, Mode, Place, Reason, StoppedBy, Summary};
pub use apply::apply_rows;
pub use evidence::evidence_hash;
pub use line_edits::{Claim, Refused, claim};
pub use rows::{Row, read_rows};

use std::fmt;

/// Why there is no answer.
#[derive(Debug)]
pub enum Problem {
    /// A sentence for the person who runs codemap.
    Refused(String),
    Index(rusqlite::Error),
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
