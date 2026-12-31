use codemap_db::unfollowed;
use codemap_modules::{BY_LANGUAGE, SCRIPTS};
use codemap_text::js;
use rusqlite::Connection;
use rustc_hash::FxHashMap;
use serde::Deserialize;

/// How many imports lead to a file, as the last run counted them. An import in
/// Python never leads to a script, so each language has its own numbers.
#[derive(Debug, Deserialize)]
pub(crate) struct ResolutionCoverage {
    pub(crate) resolved: usize,
    /// They lead to a file that isn't in the index.
    pub(crate) not_indexed: usize,
    pub(crate) unresolved: usize,
    unresolved_ratio: f64,
    top_unresolved: Vec<Specifier>,
    top_not_indexed: Vec<Specifier>,
    /// `Go`, or nothing for JavaScript.
    #[serde(skip)]
    language: Option<&'static str>,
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
    /// Of the language of this file.
    pub(crate) fn read(db: &Connection, file: &str) -> rusqlite::Result<Option<Self>> {
        let language = unfollowed::other_language(db, file)?;
        let stored = match codemap_db::meta(db, BY_LANGUAGE)? {
            Some(all) => {
                serde_json::from_str(&all).ok().and_then(|mut all: FxHashMap<String, Self>| {
                    let name = language.map(str::to_ascii_lowercase);
                    all.remove(name.as_deref().unwrap_or(SCRIPTS))
                })
            }
            None => codemap_db::meta(db, "resolution_coverage")?
                .and_then(|stored| serde_json::from_str(&stored).ok()),
        };
        Ok(stored.map(|stored| Self { language, ..stored }))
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
        let repair = match self.language {
            Some("Python") => {
                "codemap looks beside the importing file, in `src/` and in the folders that `pyproject.toml`, `setup.py` or `setup.cfg` name. Name the missing folder there, or fix the import paths."
            }
            Some("Go") => {
                "codemap finds a package by the lines `module` and `replace` of `go.mod`, and by `go.work`. Correct those, or the import paths."
            }
            Some(_) => "Fix the import paths.",
            None => {
                "Fix tsconfig `paths`/`include` or the import paths, then run `codemap --full` to rebuild graph edges."
            }
        };
        Some(format!(
            "Graph result is empty, but {failed} of {local} local import specifiers ({percent}%) do not produce dependency edges in this index (unresolved: {unresolved}, not indexed: {not_indexed}){top}. {repair}"
        ))
    }
}
