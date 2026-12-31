//! Stores the test coverage of functions, from a report that a test runner wrote.

mod elsewhere;
mod istanbul;
mod lcov;
mod report;
mod source_map;
mod sources;
mod store;
mod url;
mod v8;

use std::fs;
use std::path::{Path, PathBuf};

use codemap_db::rusqlite::Connection;
use codemap_project::Refusal;
use schemars::JsonSchema;
use serde::Serialize;

pub use elsewhere::Prefix;
use sources::Source;

const OUTDATED: &str = "The index is from an older build. Run `codemap --full`.";

pub struct Request<'a> {
    /// A report, or a folder with one. It counts from the project if it isn't
    /// absolute.
    pub path: &'a Path,
    /// The folder is what `NODE_V8_COVERAGE` names.
    pub is_runtime: bool,
    /// For a server, which must not read anything outside of the project.
    pub is_confined: bool,
    /// A folder at the start of the paths in the report that isn't here. Without
    /// it, `ingest` looks for one itself.
    pub strip_prefix: Option<&'a str>,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "IngestCoverageAnswer")]
pub struct Summary {
    pub ingested: Counts,
    pub skipped: Skipped,
    /// Files that have changed since the report was written, so its lines may
    /// belong to other functions by now.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub changed_files: Vec<String>,
    /// Rows of files that aren't in the index any more.
    pub pruned_orphans: usize,
    /// The folder of the project that relative paths count from, because the
    /// report of a package lies there.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub counted_from: String,
    /// The folder that was dropped from the start of the paths, because the
    /// report comes from a checkout elsewhere.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stripped_prefix: Option<String>,
    /// Folders that somebody can pass as the prefix to strip, when it isn't clear
    /// which one is right.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub possible_prefixes: Vec<Prefix>,
    pub format: Format,
    #[serde(skip)]
    pub source: PathBuf,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "IngestedCoverage")]
pub struct Counts {
    pub symbols: usize,
    pub files: usize,
}

#[derive(Debug, JsonSchema, Serialize)]
#[schemars(rename = "SkippedCoverage")]
pub struct Skipped {
    /// Files that aren't in the index, also those outside of the project.
    pub unmatched_files: usize,
    pub outside_root: usize,
    /// Files whose places are those of compiled code, without a source map.
    #[serde(skip_serializing_if = "is_zero")]
    pub compiled_files: usize,
}

#[expect(clippy::trivially_copy_pass_by_ref, reason = "serde wants it")]
const fn is_zero(count: &usize) -> bool {
    *count == 0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[schemars(rename = "CoverageFormat")]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Istanbul,
    Lcov,
    V8,
}

impl Format {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Istanbul => "istanbul",
            Self::Lcov => "lcov",
            Self::V8 => "v8",
        }
    }
}

/// Replaces the coverage of each file in the report. `root` is the project, with
/// all links followed.
pub fn ingest(db: &mut Connection, root: &Path, request: &Request) -> Result<Summary, Refusal> {
    let sql = |error| Refusal(codemap_db::message(&error));
    if codemap_db::is_outdated(db).map_err(sql)? {
        return Err(Refusal(OUTDATED.to_owned()));
    }
    if !db.table_exists(None, "symbols").map_err(sql)? {
        return Err(no_index(root));
    }
    let source = Source::find(root, request)?;
    let (format, report) = match &source {
        Source::Istanbul(file) => (Format::Istanbul, istanbul::read(&bytes(file)?, file)?),
        Source::Lcov(file) => {
            (Format::Lcov, lcov::read(&String::from_utf8_lossy(&bytes(file)?)).map_err(Refusal)?)
        }
        Source::V8 { folder, files } => (Format::V8, v8::read(root, folder, files)?),
    };
    let strip_prefix = request.strip_prefix.map(|prefix| report.folder(prefix)).transpose()?;
    store::store(db, root, &report, format, &source, strip_prefix.as_deref()).map_err(sql)
}

/// Files with coverage from before their last change. Each run of the index
/// notes when a file has changed. Less than a second is the same time.
pub const OUTDATED_FILES: &str = "SELECT path FROM files
    WHERE path IN (SELECT file_path FROM coverage) AND last_modified > (
      SELECT CAST(value AS INTEGER) + 1000 FROM meta
      WHERE key IN ('coverage_measured_at', 'coverage_last_ingested_at')
      ORDER BY key DESC LIMIT 1)";

/// The refusal for a project without an index.
pub fn no_index(root: &Path) -> Refusal {
    let root = root.display();
    refusal(format!(
        "there is no index for {root} yet. Run `codemap` once to build the index, then re-run ingest-coverage."
    ))
}

fn bytes(file: &Path) -> Result<Vec<u8>, Refusal> {
    fs::read(file).map_err(|error| refusal(format!("{} can't be read: {error}", file.display())))
}

#[expect(clippy::needless_pass_by_value, reason = "made for it")]
fn refusal(reason: String) -> Refusal {
    Refusal(format!("codemap ingest-coverage: {reason}"))
}
