//! What a change touches: declarations with their uses, sizes and tests, and
//! what it does to packages, exports, cycles and settings.

mod builtin;
mod compare;
mod declarations;
mod exports;
mod facts;
mod files;
mod go;
mod lost_uses;
mod markdown;
mod may_be_used;
mod nearest_test;
mod open_aliases;
mod package_updates;
mod packages;
mod positions;
mod settings;
mod source;
mod still_called;
mod unread;
mod uses;

use std::fmt;
use std::io;
use std::path::Path;
use std::thread;

use codemap_commits::{Base, NoBase, Place, changed_to_working_tree};
use codemap_db::rusqlite::{self, Connection};
use codemap_project::{Config, Refusal};

pub use compare::Kind;
pub use exports::{PackageNames, RemovedExport};
use facts::describe_change;
pub use facts::{
    BaseCommit, ChangeFacts, Complexity, DeclarationFacts, Declarations, ExportChange, Files,
    Measured, PossibleUses, RemovedDeclaration, Unknown, UnresolvedImport,
};
pub use files::WithoutCode;
pub use lost_uses::{LostUse, Users};
pub use markdown::render;
pub(crate) use markdown::{COMMAND, describe, describe_cycle, is_without_facts};
pub use may_be_used::{MayBeUsed, Reason};
pub use nearest_test::{Nearest, NearestTest};
pub use package_updates::UnreadLockfile;
pub use packages::{ChangedPackage, MentionPlace, PackageFileChange};
pub use settings::SettingsOfChange;
pub(crate) use settings::cannot_tell;
pub use uses::Uses;

pub const DEFAULT_BASE: &str = "HEAD";
pub const DEFAULT_LIMIT: usize = 30;

/// Why there is no answer.
#[derive(Debug)]
pub enum Problem {
    Refusal(Refusal),
    Database(rusqlite::Error),
    File(io::Error),
}

impl From<Refusal> for Problem {
    fn from(refusal: Refusal) -> Self {
        Self::Refusal(refusal)
    }
}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl From<io::Error> for Problem {
    fn from(error: io::Error) -> Self {
        Self::File(error)
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Refusal(refusal) => refusal.fmt(formatter),
            Self::Database(error) => formatter.write_str(&codemap_answers::errors::message(error)),
            Self::File(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for Problem {}

/// What is asked about a change.
#[derive(Debug)]
pub struct Question<'a> {
    /// The project as it is now, with the settings that count for both sides.
    pub config: &'a Config,
    pub base: BaseCommit,
    pub settings: SettingsOfChange,
    /// How many declarations are listed, or all.
    pub limit: Option<usize>,
}

/// The commit where a change starts.
pub fn find_base(root: &Path, name: &str) -> Result<BaseCommit, Refusal> {
    let commit = codemap_commits::merge_base(root, name).map_err(|problem| {
        Refusal(match problem {
            NoBase::NoRepository => "codemap: changes needs a Git repository.".to_owned(),
            NoBase::NotFound(reason) => format!("codemap: {reason}"),
        })
    })?;
    Ok(BaseCommit { name: name.to_owned(), commit })
}

/// `open` gives the index of the working tree. It is asked last, so that the
/// index is as new as it can be.
pub fn find_facts(
    question: Question,
    mut open: impl FnMut() -> Result<Connection, Refusal>,
    warn: &mut dyn FnMut(&str),
) -> Result<ChangeFacts, Problem> {
    let Question { config, base, settings, limit } = question;
    let old = Base { config, commit: &base.commit, user: &settings.user, with_all_files: false };
    let list = || {
        let place = Place { root: &config.root, state_dir: &config.state_dir };
        changed_to_working_tree(place, &base.commit)
    };
    // Files may change while a new base is made, so before all else.
    let made = old.make(&mut open)?;
    let ((now, old), changed) = thread::scope(|scope| {
        let changed = scope.spawn(list);
        let opened = match made {
            Ok(()) => old.open_with(open)?,
            Err(reason) => (open()?, Err(reason)),
        };
        Ok::<_, Refusal>((opened, changed.join().expect("it doesn't panic")))
    })?;
    let old = old.map_err(|reason| Refusal(format!("codemap: {reason}")))?;
    if let Some(warning) = old.warning() {
        warn(&warning);
    }
    let changed = changed?;
    let before = changed.files.iter().filter_map(|file| file.before.as_deref());
    old.write_files(config, &base.commit, before)?;
    describe_change(config, &now, &old, base, &changed, settings, limit)
}
