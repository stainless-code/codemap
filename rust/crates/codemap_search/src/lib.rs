//! Finds and reads code: `search`, `show`, `context` and `verify`.

mod enclosing;
pub mod files;
pub mod show;
pub mod text;

pub use enclosing::{Broken, Containers, Enclosing, EnclosingSymbol, EntryAround};
