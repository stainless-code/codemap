//! Answers `codemap query`: SQL and recipes on the index, and what is done with
//! their rows.

mod as_json;
mod baselines;
mod batch;
mod changed;
mod diff;
mod findings;
pub mod format;
mod groups;
mod measure;
mod notices;
mod question;
mod row_key;
mod schema;
pub mod signals;
mod surface;
mod tables;
mod unused_lists;
pub mod verify;

pub use as_json::{
    ComparisonAnswer, CountAnswer, DroppedBaseline, GroupedAnswer, SavedBaseline, Shape,
};
pub use baselines::{
    Baseline, compare_with_baseline, drop_baseline, list_baselines, save_baseline,
};
pub use batch::{Answers, Batch};
pub use changed::files_changed_since;
pub use diff::{Difference, diff_rows, introduced_rows, path_columns};
pub use findings::Findings;
pub use groups::{GroupBy, RowGroup, group_rows};
pub use measure::Measured;
pub use notices::{LeftOut, Notices, UnsafeLists, why_no_base, wrong_patterns};
pub use question::{Found, Prepared, Question, Texts};
pub use row_key::{add_row_keys, row_key};
pub use schema::{TableDefinition, read_schema};
pub use surface::{DecisionSurface, surface, write_surface};
pub use unused_lists::{RulesOfLists, is_marked_for_others, who_names_file};
