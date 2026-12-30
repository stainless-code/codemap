//! Questions whose rows are counted against a limit.

mod changes;
mod compare;
mod format;
mod limits;
mod result;
mod run;
mod starter;

pub use changes::{Change, GateChange, GateChanges, SettingChange, Trial};
pub use format::Format;
pub use limits::Limits;
pub use result::{BrokenGate, CountedGate, GateOutcome, GateResult, ListedGate, Status};
pub use run::{STARTER_HINT, run_gates};
pub use starter::{SkippedGate, StarterGate, StarterGates, init_starters};

pub(crate) const COMMAND: &str = "codemap gate --json";
