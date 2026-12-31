//! A project: where it is, what its config says, and which files count.

mod bundled;
pub mod config;
mod files;
mod folders;
pub mod git;
mod git_rules;
pub mod jsonc;
pub mod paths;
pub mod program;
mod repositories;
mod root;
mod scripts;
mod spelling;
pub mod state;
mod tree;
mod typed;

use std::fmt;

pub use bundled::is_bundled_text;
pub use config::{Config, Languages};
pub use files::{
    Files, Included, IncludedInAnyCase, find_files, find_files_of_commit, no_match_message,
    pick_files,
};
pub use folders::look_at_folders;
pub use git_rules::{look_at_files_of_git, look_at_known_settings, look_at_settings_of_git};
pub use repositories::repositories_left_out;
pub use root::{ProjectRoot, choose_root};
pub use spelling::{DiskSpelling, fold};
pub use tree::GitTree;
pub use typed::TypedPaths;

/// Set for a version that a project pins, so that it doesn't look for a pin
/// itself. It isn't for the programs that this one starts.
pub const PINNED: &str = "CODEMAP_PIN_RESOLVED";

/// A release sets the version of its packages when it builds.
pub const VERSION: &str = match option_env!("CODEMAP_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

/// A sentence for the person who runs codemap.
#[derive(Debug)]
pub struct Refusal(pub String);

impl fmt::Display for Refusal {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for Refusal {}
