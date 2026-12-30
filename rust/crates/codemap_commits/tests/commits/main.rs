//! Other commits, asked of real repositories.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod base;
mod changed;
#[path = "../../../../tasks/link.rs"]
mod link;
mod repository;
