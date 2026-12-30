//! `file_churn`: how often and how recently each file changed.

mod from_file;
mod history;
mod update;

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{Insert, set_meta};
use codemap_project::Config;
use codemap_text::js;
use rustc_hash::FxHashSet;

use crate::{Line, now};
use history::{History, Outcome};
pub(crate) use update::update;

struct Row {
    path: String,
    commits: f64,
    weighted_commits: f64,
    trend: Option<String>,
    lines_added: Option<f64>,
    lines_removed: Option<f64>,
    last_commit_at: Option<String>,
    computed_at: String,
    /// JSON
    days: Option<String>,
}

/// What has become of the churn that the config asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Stored {
    AsWanted,
    /// The file is fine, but names no file of the index. The rows from before
    /// still count.
    NoneInFile,
    /// The rows are those of Git instead of the file, or there are none.
    NotAsWanted,
}

/// Reads the history while the files are read.
pub(crate) struct Churn {
    reading: Option<JoinHandle<Outcome>>,
    root: PathBuf,
    half_life_days: f64,
    since: Option<String>,
}

impl Churn {
    /// `paths` are those that count.
    pub(crate) fn start(config: &Config, paths: Arc<FxHashSet<String>>) -> io::Result<Self> {
        let since = since_of(config).map(str::to_owned);
        let root = config.root.clone();
        let reading = if config.churn.file.is_some() {
            None
        } else {
            let (root, since, lines) = (root.clone(), since.clone(), config.churn.lines);
            let read = move || history::read(&root, since.as_deref(), lines, &paths, false);
            Some(thread::Builder::new().spawn(read)?)
        };
        Ok(Self { reading, root, half_life_days: config.churn.half_life_days, since })
    }

    pub(crate) fn store(
        self,
        db: &Connection,
        config: &Config,
        report: &mut dyn FnMut(Line),
    ) -> rusqlite::Result<Stored> {
        let indexed: FxHashSet<String> = db
            .prepare("SELECT path FROM files")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        if let Some(file) = &config.churn.file {
            match from_file::read(&config.root, file, &indexed) {
                Ok(rows) => {
                    store_file(db, &config.root, &rows, report)?;
                    return Ok(Stored::AsWanted);
                }
                Err(problem) => {
                    let reason = problem.reason.strip_suffix('.').unwrap_or(&problem.reason);
                    let instead = if problem.names_no_indexed_file {
                        "keeping the churn already in the index"
                    } else {
                        "using Git history instead"
                    };
                    report(Line::Note(format!("[churn] {reason}; {instead}.")));
                    if problem.names_no_indexed_file {
                        return Ok(Stored::NoneInFile);
                    }
                }
            }
        }
        let outcome = if let Some(reading) = self.reading {
            reading.join().expect("reading the history doesn't panic")
        } else {
            let (since, lines) = (self.since.as_deref(), config.churn.lines);
            history::read(&self.root, since, lines, &indexed, false)
        };
        let is_read = matches!(outcome, Outcome::Read(_));
        let mut skipped = |reason: &str| report(Line::Detail(format!("[churn] skipped: {reason}")));
        match outcome {
            Outcome::NoRepository => skipped("not a git repository"),
            Outcome::Unavailable(detail) => skipped(&format!("git unavailable ({detail})")),
            Outcome::Failed { reason, is_since_unknown } => {
                if let Some(since) = self.since.filter(|_| is_since_unknown) {
                    report(Line::Note(format!(
                        "[churn] churn.since \"{since}\" was not found, so no Git history is counted from it."
                    )));
                }
                report(Line::Detail(format!("[churn] skipped: git log failed ({reason})")));
            }
            Outcome::Read(_) if indexed.is_empty() => {}
            Outcome::Read(history) => {
                if history.lacks_file_lists() {
                    skipped("this clone lacks the file lists of old commits");
                }
                let rows: Vec<Row> = history
                    .rows(self.half_life_days)
                    .into_iter()
                    .filter(|row| indexed.contains(&row.path))
                    .collect();
                insert(db, &rows, "git")?;
                if !rows.is_empty() {
                    let count = rows.len();
                    report(Line::Detail(format!(
                        "[churn] file_churn populated: {count} files ({count} total)"
                    )));
                }
                stamp(db, &history, self.half_life_days, self.since.as_deref())?;
            }
        }
        let is_as_wanted = is_read && config.churn.file.is_none();
        Ok(if is_as_wanted { Stored::AsWanted } else { Stored::NotAsWanted })
    }
}

fn store_file(
    db: &Connection,
    root: &Path,
    rows: &[Row],
    report: &mut dyn FnMut(Line),
) -> rusqlite::Result<()> {
    insert(db, rows, "config")?;
    let commit = codemap_project::git::head(root);
    if !commit.is_empty() {
        set_meta(db, "churn_indexed_commit", &commit)?;
        set_meta(db, "churn_config_fingerprint", "json|")?;
    }
    report(Line::Detail(format!(
        "[churn] file_churn loaded from config churn.file: {} files",
        rows.len()
    )));
    Ok(())
}

fn since_of(config: &Config) -> Option<&str> {
    config.churn.since.as_deref().map(js::trim).filter(|since| !since.is_empty())
}

fn stamp(
    db: &Connection,
    history: &History,
    half_life_days: f64,
    since: Option<&str>,
) -> rusqlite::Result<()> {
    set_meta(db, "churn_indexed_commit", &history.head)?;
    set_meta(db, "churn_indexed_day", &history.day.to_string())?;
    let settings = settings_of(half_life_days, since, history.detail());
    set_meta(db, "churn_config_fingerprint", &settings)
}

/// What the rows were made with.
fn settings_of(half_life_days: f64, since: Option<&str>, detail: &str) -> String {
    format!("{}|{}|{detail}", js::number(half_life_days), since.unwrap_or_default())
}

fn insert(db: &Connection, rows: &[Row], source: &str) -> rusqlite::Result<()> {
    let mut table = Insert::new(
        db,
        "file_churn",
        "file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, \
         churn_trend, computed_at, source, commit_days",
    )?;
    table.rows(rows, |out, row| {
        out.add(&[
            &row.path,
            &row.commits,
            &row.weighted_commits,
            &row.lines_added,
            &row.lines_removed,
            &row.last_commit_at,
            &row.trend,
            &row.computed_at,
            &source,
            &row.days,
        ])
    })
}

fn computed_now() -> String {
    js::iso_time(now())
}
