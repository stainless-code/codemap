//! What coding agents get: a skill, the entries for the MCP server, and the
//! texts that tell them how to ask.

mod content;
mod files;
mod invocation;
mod jsonc;
mod old_setup;
mod parts;
mod receipt;
mod setup;
mod tools;

pub use content::{
    Generated, MCP_INSTRUCTIONS, RecipeLine, Render, Skill, Topic, recipes_section, rule,
    schema_section,
};
pub use old_setup::{OldFile, OldState, find_old_setup, find_old_user_wide_file};
pub use setup::{AgentFile, Install, Server, Status, detect_tools, install, status, uninstall};
pub use tools::{Format, SHARED_SKILLS, TOOLS, Tool};

const VERSION: &str = env!("CARGO_PKG_VERSION");
