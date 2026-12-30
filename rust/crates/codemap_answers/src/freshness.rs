//! How much of the project the index holds, and whether it is behind.

use std::path::Path;

use codemap_db::rusqlite::{self, Connection};
use codemap_project::{Refusal, git};
use serde::Serialize;
use serde_json::Value;

/// More would hide the rest of a warning.
const MOST_ANCHORS: usize = 3;

/// As JSON, it is the `index_freshness` that servers send.
#[derive(Clone, Debug, Serialize)]
pub struct Freshness {
    pub coverage: Coverage,
    pub parse_error_files: i64,
    /// The commit that is checked out.
    pub head_commit: Option<String>,
    pub last_indexed_commit: Option<String>,
    pub commit_drift: bool,
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution_coverage: Option<Value>,
    /// If the index was brought up to date for this answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_indexed: Option<AutoIndexed>,
}

#[derive(Clone, Debug, Serialize)]
pub struct AutoIndexed {
    /// `full`, `incremental` or `scoped`
    pub mode: &'static str,
    pub files: i64,
    pub elapsed_ms: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Full,
    /// Only the files that some questions needed.
    Partial,
}

#[derive(Clone, Debug, Serialize)]
pub struct Coverage {
    #[serde(rename = "coverage")]
    pub state: State,
    pub indexed_files: i64,
    /// All files of the project, when they were last counted.
    pub include_set_files: i64,
    /// The names and files that a partial index was made for.
    pub anchors: Vec<String>,
}

impl Freshness {
    pub(crate) fn read(db: &Connection, root: &Path, coverage: Coverage) -> rusqlite::Result<Self> {
        let sql = "SELECT count(DISTINCT file_path) FROM parse_errors";
        let resolution = codemap_db::meta(db, "resolution_coverage")?;
        let head_commit = Some(git::head(root)).filter(|commit| !commit.is_empty());
        let last_indexed_commit = codemap_db::meta(db, "last_indexed_commit")?;
        let commit_drift = head_commit.is_some()
            && last_indexed_commit.is_some()
            && head_commit != last_indexed_commit;
        let mut freshness = Self {
            coverage,
            parse_error_files: db.query_row(sql, [], |row| row.get(0))?,
            head_commit,
            last_indexed_commit,
            commit_drift,
            warning: None,
            resolution_coverage: resolution.and_then(|text| serde_json::from_str(&text).ok()),
            auto_indexed: None,
        };
        freshness.warning = freshness.find_warning();
        Ok(freshness)
    }

    fn find_warning(&self) -> Option<String> {
        let Coverage { state, indexed_files, include_set_files, anchors } = &self.coverage;
        if *state == State::Partial {
            let shown = anchors.iter().take(MOST_ANCHORS).map(String::as_str);
            let mut scope = shown.collect::<Vec<_>>().join(", ");
            if let Some(more) = anchors.len().checked_sub(MOST_ANCHORS).filter(|more| *more > 0) {
                scope = format!("{scope} and {more} more");
            }
            let scope = if scope.is_empty() { scope } else { format!(" scoped to {scope};") };
            return Some(format!(
                "Index coverage is partial — {indexed_files} of {include_set_files} files indexed;{scope} run `codemap` for a full index before trusting a whole-repo answer."
            ));
        }
        let short = |commit: &str| commit.chars().take(7).collect::<String>();
        match (&self.last_indexed_commit, &self.head_commit) {
            (None, _) => {
                Some("No indexed commit recorded; run `codemap` to build the index.".to_owned())
            }
            (Some(indexed), Some(head)) if self.commit_drift => Some(format!(
                "Index was built at {} but HEAD is {}; run `codemap` to catch up.",
                short(indexed),
                short(head)
            )),
            _ => None,
        }
    }

    /// Lines for the person who runs codemap.
    pub fn notes(&self) -> Vec<String> {
        let first = match &self.auto_indexed {
            Some(AutoIndexed { mode, files, elapsed_ms }) => {
                Some(format!("Auto-indexed ({mode}) {files} file(s) in {elapsed_ms}ms."))
            }
            None => self.warning.clone(),
        };
        let is_partial = self.coverage.state == State::Partial;
        first.into_iter().chain(is_partial.then(|| self.coverage.line())).collect()
    }
}

impl Coverage {
    pub(crate) fn read(db: &Connection, state: State) -> rusqlite::Result<Self> {
        let indexed_files = db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))?;
        if state == State::Full {
            let include_set_files = indexed_files;
            return Ok(Self { state, indexed_files, include_set_files, anchors: Vec::new() });
        }
        let texts = |key| -> rusqlite::Result<Vec<String>> {
            let text = codemap_db::meta(db, key)?.unwrap_or_default();
            Ok(serde_json::from_str(&text).unwrap_or_default())
        };
        let covered = i64::try_from(texts("index_coverage_files")?.len()).unwrap_or(i64::MAX);
        let counted = codemap_db::meta(db, "index_coverage_include_set")?;
        let counted = counted.and_then(|count| count.parse().ok()).filter(|count| *count > 0);
        Ok(Self {
            state,
            indexed_files: covered,
            include_set_files: counted.unwrap_or(covered),
            anchors: texts("index_coverage_anchors")?,
        })
    }

    /// Refuses to answer from a part of the project.
    pub fn check(&self, reader: &str) -> Result<(), Refusal> {
        if self.state == State::Full {
            return Ok(());
        }
        let Self { indexed_files, include_set_files, .. } = self;
        Err(Refusal(format!(
            "{reader} reads the whole index, but the index is partial — {indexed_files} of {include_set_files} files{} — so the answer would be incomplete. Run `codemap --full` for a complete index.",
            self.scope()
        )))
    }

    fn line(&self) -> String {
        let state = if self.state == State::Full { "full" } else { "partial" };
        let Self { indexed_files, include_set_files, .. } = self;
        format!(
            "Index coverage: {state} — {indexed_files} of {include_set_files} files indexed{}.",
            self.scope()
        )
    }

    fn scope(&self) -> String {
        if self.anchors.is_empty() {
            return String::new();
        }
        format!(" (scoped to {})", self.anchors.join(", "))
    }
}
