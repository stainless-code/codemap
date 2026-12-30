//! Fills the index of a project: reads all files, and writes their rows and
//! everything that is derived from them in one transaction.

mod changes;
mod churn;
mod coverage;
mod fingerprint;
mod freshness;
mod imports_only;
mod inspect;
mod lock;
mod open;
mod parallel;
mod phases;
mod pool;
mod read;
mod rows;
mod run;
mod settings;

use std::time::SystemTime;

pub use coverage::IndexCoverage;
pub use fingerprint::{modules, settings_of, tsconfig};
pub use freshness::{AutoIndexed, Freshness};
pub use imports_only::read_imports;
pub use inspect::has_current_files;
pub use lock::{Lock, Running, is_alive};
pub use open::{Need, Opened, has_index, open_current, open_if_current};
pub use run::{Problem, index_commit, run_full};

/// One line for the person who runs codemap.
#[derive(Debug)]
pub enum Line {
    /// For stdout
    Result(String),
    /// For stderr
    Note(String),
    /// For stderr too, but only when somebody asked for the run, and not when a
    /// question needed an index.
    Detail(String),
}

/// Milliseconds since 1970.
fn now() -> i64 {
    let passed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
    i64::try_from(passed.as_millis()).unwrap_or(i64::MAX)
}
