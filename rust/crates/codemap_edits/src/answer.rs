//! What a run changed, or would change.

use rustc_hash::FxHashSet;
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    DryRun,
    Apply,
}

#[derive(Clone, Debug, Serialize)]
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ChangedFile {
    pub file_path: String,
    pub rows_applied: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Conflict {
    pub file_path: String,
    pub line_start: u64,
    pub before_pattern: String,
    pub actual_at_line: String,
    pub reason: Reason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Place {
    pub file_path: String,
    pub line_start: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Summary {
    pub files: usize,
    pub files_modified: usize,
    pub rows: usize,
    pub rows_applied: usize,
    pub conflicts: usize,
    pub files_with_conflicts: usize,
}

/// Why `--until-empty` ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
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

/// Why a row can't be applied.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reason {
    FileMissing,
    LineOutOfRange,
    LineDrifted,
    OutsideOfProject,
    Symlink,
    GitMetadata,
    FileChanged,
    NotUtf8,
    InvalidIfHash,
    InvalidColumn,
    Duplicate,
    EvidenceStale,
    EvidenceUnverifiable,
    InvalidEvidence,
}

impl Reason {
    pub const fn text(self) -> &'static str {
        match self {
            Self::FileMissing => "file missing",
            Self::LineOutOfRange => "line out of range",
            Self::LineDrifted => "line content drifted",
            Self::OutsideOfProject => "path escapes project root",
            Self::Symlink => "path is a symlink",
            Self::GitMetadata => "path targets Git metadata",
            Self::FileChanged => "file content changed since rows were computed",
            Self::NotUtf8 => "file is not valid UTF-8",
            Self::InvalidIfHash => "invalid if_hash",
            Self::InvalidColumn => "invalid column_start",
            Self::Duplicate => "duplicate edit on same line",
            Self::EvidenceStale => "evidence stale",
            Self::EvidenceUnverifiable => "evidence unverifiable",
            Self::InvalidEvidence => "invalid evidence_hash",
        }
    }

    /// The row was found in another state of the code than the one of the index.
    pub const fn is_about_evidence(self) -> bool {
        matches!(self, Self::EvidenceStale | Self::EvidenceUnverifiable)
    }
}

impl Serialize for Reason {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.text())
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
