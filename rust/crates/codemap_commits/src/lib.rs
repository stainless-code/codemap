//! Other commits than the one that is checked out: which files changed since
//! then, and an index of what the project was there.

mod base;
mod changed;
mod commit;
mod git;
mod revision;

pub use base::{Base, BaseIndex, tidy_cache};
pub use changed::{
    Changed, ChangedFile, Place, changed_since, changed_to_working_tree, moved_paths,
};
pub use commit::{Commit, CommitFile, FileKind};
pub use git::project_folder;
pub use revision::{NoBase, merge_base, resolve};
