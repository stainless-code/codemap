//! `codemap unlock`

use std::process::ExitCode;

use codemap_index::Lock;
use codemap_project::{Refusal, state};

use crate::Project;
use crate::output::{note, print};

const HELP: &str = "Usage: codemap unlock [--force]

Remove a stale cross-process index lock (<state-dir>/index.lock).

Flags:
  --force    Remove the lock even when the holder PID is still alive
  --help, -h Show this help

When indexing fails with \"Index already running\", another codemap process
(MCP, watch or CLI) may hold the lock. If that process died,
run `codemap unlock`. See <state-dir>/errors.log for per-file parse failures.
";

pub(crate) fn run(project: &Project) -> Result<ExitCode, Refusal> {
    let mut is_forced = false;
    for arg in &project.args.rest[1..] {
        match &**arg {
            "--help" | "-h" => {
                print(HELP);
                return Ok(ExitCode::SUCCESS);
            }
            "--force" => is_forced = true,
            arg => {
                return Err(Refusal(format!(
                    "codemap: unknown option \"{arg}\". Run codemap unlock --help for usage."
                )));
            }
        }
    }
    let state_dir = project.state_dir();
    state::check_folder(&state_dir)?;
    let was_there = Lock::remove(&state_dir, is_forced)?;
    note(if was_there { "Index lock removed." } else { "No index lock present." });
    Ok(ExitCode::SUCCESS)
}
