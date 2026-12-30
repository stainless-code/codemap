//! Answers `codemap query`: SQL and recipes on the index, and what is done with
//! their rows.

mod changed;
mod findings;
mod question;
mod row_key;
mod schema;

pub use changed::files_changed_since;
pub use findings::Findings;
pub use question::Question;
pub use row_key::{add_row_keys, row_key};
pub use schema::read_schema;
