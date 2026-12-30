//! Questions whose rows are counted against a limit.

mod changes;
mod result;

pub use changes::{Change, GateChange, GateChanges, SettingChange, Trial};
pub use result::{BrokenGate, CountedGate, GateOutcome, GateResult, Status};

pub(crate) const COMMAND: &str = "codemap gate --json";
