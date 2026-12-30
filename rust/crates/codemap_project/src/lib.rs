//! A project: where it is, what its config says, and which files count.

mod bundled;
pub mod config;
mod files;
pub mod git;
pub mod jsonc;
pub mod paths;
mod root;
mod spelling;
pub mod state;
mod tree;
mod typed;

use std::fmt;

pub use config::Config;
pub use files::{
    Files, Included, IncludedInAnyCase, find_files, find_files_of_commit, no_match_message,
    pick_files,
};
pub use root::{ProjectRoot, choose_root};
pub use spelling::{DiskSpelling, fold};
pub use tree::GitTree;
pub use typed::TypedPaths;

/// A sentence for the person who runs codemap.
#[derive(Debug)]
pub struct Refusal(pub String);

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for Refusal {}
