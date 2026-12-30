//! Other commits, asked of real repositories.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod base;
mod changed;
mod copied;
#[path = "../../../../tasks/link.rs"]
mod link;
mod repository;
#[path = "../../../codemap_index/tests/updates/rows.rs"]
mod rows;
