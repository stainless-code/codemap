//! Finds and reads code: `search`, `show`, `file` and `context`.

pub mod context;
mod enclosing;
pub mod file;
pub mod files;
pub mod show;
pub mod text;

pub use enclosing::{Broken, Containers, Enclosing, EnclosingSymbol, EntryAround};
