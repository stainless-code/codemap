//! What every answer needs: SQL on the index, texts for what went wrong, and
//! rows as a table or as JSON. For commands and for servers.

pub mod errors;
mod rows;
pub mod sql;
mod table;

pub use rows::{Row, Rows, objects_to_table};
