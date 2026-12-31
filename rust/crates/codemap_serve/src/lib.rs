//! `codemap mcp` and `codemap serve`: the same tools for agents and for
//! scripts, over MCP on stdin and stdout, and over HTTP.

mod answer;
mod checkout;
mod helper;
mod http;
mod index;
mod life;
mod mcp;
mod resources;
mod runs;
mod server;
mod settings;
mod stop;
mod tools;
mod turns;
mod watch;
mod worktrees;

pub use helper::{Order, work_from_server};
pub use http::{Health, HttpOptions, check_host, run as run_http};
pub use index::{BASE_INDEX, INDEX};
pub use mcp::run as run_mcp;
pub use server::Project;
pub use settings::Place;
pub use tools::read_batch;
pub use watch::{WatchOptions, run as run_watch};

/// Logs go to stderr, because stdout belongs to the protocol. Nobody may read
/// them, which is no failure.
fn log(line: impl std::fmt::Display) {
    use std::io::Write;
    // In one piece, because several threads write.
    drop(std::io::stderr().write_all(format!("{line}\n").as_bytes()));
}
