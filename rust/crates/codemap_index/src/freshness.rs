//! What an answer says about the index that it comes from.

use codemap_db::meta;
use codemap_db::rusqlite::{self, Connection};
use codemap_modules::ResolutionCoverage;
use codemap_project::{Config, GitTree, git};
use schemars::JsonSchema;
use serde::Serialize;

use crate::changes::{self, Look};
use crate::coverage::IndexCoverage;
use crate::inspect::{self, State};
use crate::run::Mode;
use crate::settings;

/// `index_freshness` in the answers.
#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "IndexFreshness")]
#[expect(clippy::struct_excessive_bools, reason = "the fields of the answer")]
pub struct Freshness {
    pub coverage: IndexCoverage,
    pub parse_error_files: i64,
    pub head_commit: Option<String>,
    pub last_indexed_commit: Option<String>,
    /// Another commit is checked out than the one of the index.
    pub commit_drift: bool,
    pub watch_active: bool,
    /// The watcher knows of changes that aren't in the index yet.
    pub pending_sync: bool,
    pub pending_paths: usize,
    pub reindex_in_flight: bool,
    pub warning: Option<String>,
    /// Only if somebody has looked at the files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_ahead_of_index: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unindexed_change_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_incompatible: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution_coverage: Option<ResolutionCoverage>,
    /// The index was updated for this answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_indexed: Option<AutoIndexed>,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct AutoIndexed {
    pub mode: Mode,
    pub files: usize,
    pub elapsed_ms: u64,
}

impl Freshness {
    /// Compares the commits, not the files.
    pub fn read(db: &Connection, config: &Config) -> rusqlite::Result<Self> {
        Self::read_at(db, git::head(&config.root))
    }

    /// For somebody who knows which commit is checked out, `""` without one.
    pub fn read_at(db: &Connection, commit: String) -> rusqlite::Result<Self> {
        let head_commit = Some(commit).filter(|head| !head.is_empty());
        let last_indexed_commit = meta(db, "last_indexed_commit")?;
        let parse_error_files =
            db.query_row("SELECT count(DISTINCT file_path) FROM parse_errors", [], |row| {
                row.get(0)
            })?;
        let mut freshness = Self {
            coverage: IndexCoverage::read(db)?,
            parse_error_files,
            commit_drift: head_commit.is_some()
                && last_indexed_commit.is_some()
                && head_commit != last_indexed_commit,
            head_commit,
            last_indexed_commit,
            watch_active: false,
            pending_sync: false,
            pending_paths: 0,
            reindex_in_flight: false,
            warning: None,
            disk_ahead_of_index: None,
            unindexed_change_count: None,
            history_incompatible: None,
            resolution_coverage: ResolutionCoverage::stored(db)?,
            auto_indexed: None,
        };
        freshness.warn();
        Ok(freshness)
    }

    /// Looks at the files, too, and changes nothing. `results` is the word for
    /// what nobody should trust before the next run.
    pub fn check(
        db: &Connection,
        config: &Config,
        needs_churn: bool,
        results: &str,
    ) -> rusqlite::Result<Self> {
        let mut freshness = Self::read(db, config)?;
        let config = settings::with_stored(db, config);
        if matches!(inspect::inspect(db, &config, needs_churn)?, State::Current { .. }) {
            freshness.warning = None;
            return Ok(freshness);
        }
        if freshness.warning.is_some() {
            return Ok(freshness);
        }
        freshness.count_changes(db, &config)?;
        if freshness.warning.is_none() {
            freshness.warning = Some(format!(
                "Index is stale; run `codemap` to refresh it before trusting {results}."
            ));
        }
        Ok(freshness)
    }

    /// How many files differ from the index.
    pub fn count_changes(&mut self, db: &Connection, config: &Config) -> rusqlite::Result<()> {
        let (tree, look) = GitTree::read_beside(config, || Look::at(db, config));
        let is_moved = inspect::is_moved(db, config)?;
        let changes = changes::find(db, config, tree.as_ref(), look?, is_moved)?;
        let count = changes.as_ref().map(changes::Changes::count);
        self.disk_ahead_of_index = Some(count != Some(0));
        self.unindexed_change_count = Some(count.unwrap_or(0));
        self.history_incompatible = Some(count.is_none());
        self.warn();
        Ok(())
    }

    /// Sets the warning again, after a field has changed.
    pub fn warn(&mut self) {
        self.warning = self.reason_to_warn();
    }

    fn reason_to_warn(&self) -> Option<String> {
        if self.pending_sync {
            return Some(match self.pending_paths {
                0 => {
                    "Index reindex in progress; query results may not reflect the latest edits yet."
                        .to_owned()
                }
                count => format!(
                    "Index sync pending — {count} file(s) queued; query results may not reflect the latest edits yet."
                ),
            });
        }
        if self.coverage.is_partial() {
            let IndexCoverage { indexed_files, include_set_files, anchors, .. } = &self.coverage;
            let shown = anchors.iter().take(3).map(String::as_str).collect::<Vec<_>>().join(", ");
            let more = match anchors.len().saturating_sub(3) {
                0 => String::new(),
                more => format!(" and {more} more"),
            };
            let scope =
                if shown.is_empty() { String::new() } else { format!(" scoped to {shown}{more};") };
            return Some(format!(
                "Index coverage is partial — {indexed_files} of {include_set_files} files indexed;{scope} run `codemap` for a full index before trusting a whole-repo answer."
            ));
        }
        if self.history_incompatible == Some(true) {
            return Some("Git history is incompatible with the indexed commit; run `codemap --full` to rebuild.".to_owned());
        }
        let Some(indexed) = &self.last_indexed_commit else {
            return Some(
                "No indexed commit recorded; run `codemap` to build the index.".to_owned(),
            );
        };
        if self.commit_drift {
            let short = |commit: &str| commit.chars().take(7).collect::<String>();
            return Some(format!(
                "Index was built at {} but HEAD is {}; run `codemap` to catch up.",
                short(indexed),
                self.head_commit.as_deref().map_or_else(|| "?".to_owned(), short)
            ));
        }
        match self.unindexed_change_count {
            Some(count) if count > 0 => Some(format!(
                "Working tree has {count} unindexed change(s); run `codemap` or enable watch before trusting structural queries."
            )),
            _ => None,
        }
    }

    /// Lines for stderr, as every command prints them.
    pub fn notes(&self) -> Vec<String> {
        let mut notes = Vec::new();
        if let Some(AutoIndexed { mode, files, elapsed_ms }) = &self.auto_indexed {
            notes.push(format!("Auto-indexed ({mode}) {files} file(s) in {elapsed_ms}ms."));
        } else {
            notes.extend(self.warning.clone());
        }
        if self.coverage.is_partial() {
            let IndexCoverage { indexed_files, include_set_files, .. } = &self.coverage;
            notes.push(format!(
                "Index coverage: partial — {indexed_files} of {include_set_files} files indexed{}.",
                self.coverage.scope()
            ));
        }
        notes
    }
}
