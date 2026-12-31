//! How things hang together: who calls a function, what it calls, how one leads
//! to another, and which tests a change concerns. See `README.md`.

mod affected;
mod aliases;
mod answer;
mod asked_names;
mod by_framework;
mod class_members;
mod conditions;
mod coverage;
mod explore;
mod folders;
mod glob;
mod go_types;
mod java_calls;
mod languages;
mod left_out;
mod line_code;
mod lost_imports;
mod member_name;
mod module_objects;
mod object_functions;
mod open_importers;
mod place;
mod possible_calls;
mod properties;
mod removed_member;
mod snippets;
mod sql;
mod still_named;
mod subtypes;
mod target_kind;
mod templates;
mod test_files;
mod trace;
mod untied_uses;
mod unused_lists;
mod uses_as_type;
mod versions;
mod walk;
mod words;

use std::fmt;

use codemap_project::Refusal;
use rusqlite::Connection;

pub use affected::{
    Affected, AffectedAction, AffectedCoverage, AffectedEnd, AffectedProject, AffectedQuestion,
    AffectedSummary, AffectedTest, GoneFiles, GoneImporters, MoreImporters, PackageUpdate,
    ReachedFile, TestFilter, affected, changed_paths, concerns_packages, find_gone_files,
    has_test_name, importers_of, nothing_affected, package_updates_between, walk_with_packages,
    wrong_test_reads,
};
pub use aliases::{
    aliases_that_may_lead_to, aliases_without_a_file, files_behind_alias, unfollowed_aliases,
};
pub use answer::go::find_methods_named_in_texts;
pub use answer::{
    Callers, Folder, Impact, ImpactMatch, ImpactQuestion, MoreFolders, Summary, find_impact,
};
pub use asked_names::{Asked, find_asked_names};
pub use class_members::{ClassMembers, Member, Replaced};
pub use conditions::uses_under_conditions;
pub use explore::{Exploration, ExploreQuestion, Neighbour, Truncation, explore};
pub use left_out::left_out_note;
pub use lost_imports::{AskedFor, lost_imports};
pub use module_objects::{
    ModuleObjectUse, ModuleObjectUses, NamedUse, Use, add_module_object_uses,
    all_module_object_uses, find_module_object_uses,
};
pub use open_importers::OpenImporters;
pub use place::Place;
pub use possible_calls::{NotChecked, OutsideCaller, PossibleCallPlace, PossibleCalls};
pub use removed_member::{MemberUse, RunBy, find_member_uses, who_runs_member};
pub use snippets::{Snippet, SymbolMatch, find_symbols};
pub use sql::{CALLS_ON_UNKNOWN_CLASS, ENTRY_NAME, NAMESPACES, NOT_IMPORT_OR_EXPORT, OFFERS};
pub use still_named::StillNamed;
pub use target_kind::PropertyKind;
pub use templates::find_uses_in_templates;
pub use trace::{Hop, PathVia, Trace, TraceQuestion, TraceTruncation, trace};
pub use untied_uses::{ListOfUses, untied_uses};
pub use unused_lists::{Doubt, UnusedLists};
pub use walk::{
    Backend, BaseMember, Direction, Directions, Edge, Kind, SkippedBackend, Target, Termination,
    Via,
};

/// Why there is no answer.
#[derive(Debug)]
pub enum Problem {
    /// The question can't be answered as it is asked.
    Refused(String),
    Index(rusqlite::Error),
}

impl fmt::Display for Problem {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Refused(reason) => formatter.write_str(reason),
            Self::Index(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for Problem {}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        Self::Index(error)
    }
}

impl From<Refusal> for Problem {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal.0)
    }
}

/// Another program may write the index between two queries, so an answer reads
/// all of it at one time.
fn in_snapshot<T>(
    db: &Connection,
    read: impl FnOnce() -> Result<T, Problem>,
) -> Result<T, Problem> {
    let _snapshot = if db.is_autocommit() { Some(db.unchecked_transaction()?) } else { None };
    read()
}
