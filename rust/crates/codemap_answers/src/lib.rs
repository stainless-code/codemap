//! What every answer needs: an index that can answer, SQL on it, texts for what
//! went wrong, and rows as a table or as JSON. For commands and for servers.

pub mod errors;
mod freshness;
mod index;
mod rows;
pub mod sql;
mod table;

pub use freshness::{AutoIndexed, Coverage, Freshness, State};
pub use index::{Index, Unusable};
pub use rows::Rows;
