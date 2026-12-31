//! What a run changed, or would change.

use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "ApplyMode")]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    DryRun,
    Apply,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "ApplyAnswer")]
pub struct Answer {
    pub mode: Mode,
    pub applied: bool,
    pub files: Vec<ChangedFile>,
    pub conflicts: Vec<Conflict>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    pub summary: Summary,
    /// Places that may mean the same thing and were left alone.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub skipped_uses: Vec<Place>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub passes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminated_by: Option<StoppedBy>,
}

#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "AppliedFile")]
pub struct ChangedFile {
    pub file_path: String,
    pub rows_applied: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "ApplyConflict")]
pub struct Conflict {
    pub file_path: String,
    pub line_start: u64,
    pub before_pattern: String,
    pub actual_at_line: String,
    pub reason: Reason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "SkippedUse")]
pub struct Place {
    pub file_path: String,
    /// 1 if the file could not be read.
    pub line_start: u64,
    /// Why codemap can't say more about this file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "ApplySummary")]
pub struct Summary {
    pub files: usize,
    pub files_modified: usize,
    pub rows: usize,
    pub rows_applied: usize,
    pub conflicts: usize,
    pub files_with_conflicts: usize,
}

/// Why `--until-empty` ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "ApplyEnd")]
#[serde(rename_all = "kebab-case")]
pub enum StoppedBy {
    Empty,
    Cap,
    Conflicts,
    Complete,
}

impl StoppedBy {
    pub const fn text(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::Cap => "cap",
            Self::Conflicts => "conflicts",
            Self::Complete => "complete",
        }
    }
}

macro_rules! reasons {
    ($($name:ident = $text:literal,)*) => {
        /// Why a row can't be applied.
        #[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
        #[schemars(rename = "ConflictReason")]
        pub enum Reason {
            $(#[serde(rename = $text)] $name,)*
        }

        impl Reason {
            pub const fn text(self) -> &'static str {
                match self {
                    $(Self::$name => $text,)*
                }
            }
        }
    };
}

reasons! {
    FileMissing = "file missing",
    LineOutOfRange = "line out of range",
    LineDrifted = "line content drifted",
    OutsideOfProject = "path escapes project root",
    Symlink = "path is a symlink",
    GitMetadata = "path targets Git metadata",
    OtherRepository = "path belongs to another worktree or repository",
    FileChanged = "file content changed since rows were computed",
    NotUtf8 = "file is not valid UTF-8",
    InvalidIfHash = "invalid if_hash",
    InvalidColumn = "invalid column_start",
    Duplicate = "duplicate edit on same line",
    EvidenceStale = "evidence stale",
    EvidenceUnverifiable = "evidence unverifiable",
    InvalidEvidence = "invalid evidence_hash",
    NewPlaceTaken = "new place is taken",
}

impl Reason {
    /// The row was found in another state of the code than the one of the index.
    pub const fn is_about_evidence(self) -> bool {
        matches!(self, Self::EvidenceStale | Self::EvidenceUnverifiable)
    }
}

impl Answer {
    /// Nothing found and nothing done.
    pub(crate) fn empty(mode: Mode) -> Self {
        Self {
            mode,
            applied: false,
            files: Vec::new(),
            conflicts: Vec::new(),
            hint: None,
            summary: Summary::default(),
            skipped_uses: Vec::new(),
            passes: None,
            terminated_by: None,
        }
    }

    pub(crate) fn refuse(&mut self, conflicts: Vec<Conflict>) {
        let files: FxHashSet<&str> = conflicts.iter().map(|row| row.file_path.as_str()).collect();
        self.summary.files_with_conflicts = files.len();
        self.summary.conflicts = conflicts.len();
        self.hint = hint(&conflicts);
        self.conflicts = conflicts;
    }
}

fn hint(conflicts: &[Conflict]) -> Option<String> {
    let refused = conflicts.iter().filter(|row| row.reason.is_about_evidence()).count();
    if refused == 0 {
        return None;
    }
    let is_unknown = conflicts.iter().any(|row| row.reason == Reason::EvidenceUnverifiable);
    Some(if is_unknown {
        format!(
            "codemap apply: {refused} row(s) carry an evidence_hash this run cannot check — no index is available, or a cited path is not an indexed file. Build or refresh the index with `codemap`; if a cited path is spelled differently from the index (e.g. `./src/a.ts` for `src/a.ts`), fix the recipe to emit indexed project-relative paths. Then re-run the recipe and apply the fresh rows."
        )
    } else {
        format!(
            "codemap apply: {refused} row(s) are anchored to evidence that changed. Re-run the recipe (or `codemap query --surface`) against the current index and apply the fresh rows."
        )
    })
}
