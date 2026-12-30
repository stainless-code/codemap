//! Finds and reads code: `search`, `show`, `context` and `verify`.

pub mod context;
mod enclosing;
pub mod file;
pub mod files;
pub mod show;
pub mod text;

pub use enclosing::{Broken, Containers, Enclosing, EnclosingSymbol, EntryAround};
