//! `codemap mcp` and `codemap serve`: the same tools for agents and for
//! scripts, over MCP on stdin and stdout, and over HTTP.

mod answer;
mod http;
mod index;
mod life;
mod mcp;
mod resources;
mod server;
mod stop;
mod tools;

pub use http::{HttpOptions, check_host, run as run_http};
pub use life::end_with_parent;
pub use mcp::run as run_mcp;
pub use server::Project;

const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Logs go to stderr, because stdout belongs to the protocol. Nobody may read
/// them, which is no failure.
fn log(line: impl std::fmt::Display) {
    use std::io::Write;
    drop(writeln!(std::io::stderr(), "{line}"));
}
