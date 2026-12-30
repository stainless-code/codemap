//! Answers `codemap query`: SQL and recipes on the index, and what is done with
//! their rows.

mod changed;
mod diff;
mod findings;
mod question;
mod row_key;
mod schema;
pub mod signals;

pub use changed::files_changed_since;
pub use diff::{Difference, diff_rows, introduced_rows, path_columns};
pub use findings::Findings;
pub use question::Question;
pub use row_key::{add_row_keys, row_key};
pub use schema::read_schema;
