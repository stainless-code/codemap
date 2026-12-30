use codemap_text::js;
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;

/// How many imports lead to a file, as the last full run counted them.
#[derive(Debug, Deserialize)]
pub(crate) struct ResolutionCoverage {
    pub(crate) resolved: usize,
    /// They lead to a file that isn't in the index.
    pub(crate) not_indexed: usize,
    pub(crate) unresolved: usize,
    unresolved_ratio: f64,
    top_unresolved: Vec<Specifier>,
    top_not_indexed: Vec<Specifier>,
}

#[derive(Debug, Deserialize)]
struct Specifier {
    specifier: String,
    count: usize,
}

/// Below this share, the usual reasons are single files that are generated.
/// Above it, whole folders are missing.
const MANY_UNRESOLVED: f64 = 0.2;
const FEW_IMPORTS: usize = 5;

impl ResolutionCoverage {
    pub(crate) fn read(db: &Connection) -> rusqlite::Result<Option<Self>> {
        let stored: Option<String> = db
            .query_row("SELECT value FROM meta WHERE key = 'resolution_coverage'", [], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(stored.and_then(|stored| serde_json::from_str(&stored).ok()))
    }

    /// The import that most often leads nowhere.
    pub(crate) fn example(&self) -> Option<&str> {
        let first = self.top_unresolved.first().or_else(|| self.top_not_indexed.first());
        first.map(|first| &*first.specifier)
    }

    /// Why an answer may be empty although there is something.
    pub(crate) fn graph_empty_warning(&self) -> Option<String> {
        let Self { unresolved, not_indexed, .. } = self;
        let failed = unresolved + not_indexed;
        let local = self.resolved + failed;
        if local < FEW_IMPORTS || self.unresolved_ratio < MANY_UNRESOLVED {
            return None;
        }
        let percent = js::number((self.unresolved_ratio * 100.0).round());
        let top: Vec<_> = self
            .top_unresolved
            .iter()
            .chain(&self.top_not_indexed)
            .take(3)
            .map(|top| format!("{} ({})", top.specifier, top.count))
            .collect();
        let top = if top.is_empty() { String::new() } else { format!("; top: {}", top.join(", ")) };
        Some(format!(
            "Graph result is empty, but {failed} of {local} local import specifiers ({percent}%) do not produce dependency edges in this index (unresolved: {unresolved}, not indexed: {not_indexed}){top}. Fix tsconfig `paths`/`include` or the import paths, then run `codemap --full` to rebuild graph edges."
        ))
    }
}
