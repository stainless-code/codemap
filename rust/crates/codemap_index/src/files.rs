//! Reads files on several threads, and hands their rows over one by one.

use std::sync::Arc;
use std::thread;

use codemap_db::rows::Rows;
use codemap_db::rusqlite::{self, Connection, ErrorCode};
use codemap_project::{Config, state};
use codemap_text::js;

use crate::languages::{Language, language_of};
use crate::now;
use crate::phases::Phase;
use crate::pool::{Finished, Pool};
use crate::python::PythonProject;
use crate::read::{Attempt, Content, Files, Unreadable, Wants, positive_number, read};
use crate::report::Stored;
use crate::run::Problem;
use crate::session::Session;

/// Others can see how far a run is, but not after each file.
const PROGRESS_EVERY: usize = 250;
/// More don't help, because one thread writes all rows.
const MAX_THREADS: usize = 8;

/// `store` gets each file, in this order, with its rows. There are none if it
/// can't be read, or if it is gone.
pub(crate) fn read_files(
    db: &Connection,
    config: &Config,
    paths: &[String],
    python: Option<&Arc<PythonProject>>,
    session: &mut Session,
    mut store: impl FnMut(&str, Option<&Rows>) -> rusqlite::Result<()>,
) -> Result<Stored, Problem> {
    let total = paths.len();
    let files = Arc::new(Files {
        root: config.root.clone(),
        paths: paths.to_vec(),
        wants: Wants {
            clone_tokens: config.clones.enabled,
            python: python.cloned(),
            previews: config.previews,
        },
        unwritten: codemap_disk::unwritten_here(),
    });
    let mut pool = Pool::start(files, total, threads())?;
    let mut stored = Stored::default();
    for (index, path) in paths.iter().enumerate() {
        if index % PROGRESS_EVERY == 0 {
            session.report_progress(index, total);
        }
        session.phases.enter(Phase::Parse);
        let finished = pool.next()?.expect("one for each path");
        session.phases.enter(Phase::Insert);
        if let Finished::Crashed(reason) = &finished {
            log_error(config, path, &format!("the parser panicked: {reason}"), session);
        }
        let content = match content_of(config, path, python, finished) {
            Ok(content) => content,
            Err(Unreadable { reason }) => {
                stored.unreadable.extend(reason.map(|reason| (path.clone(), reason)));
                store(path, None)?;
                continue;
            }
        };
        session.phases.add_parsed(path, content.took);
        if let Some(reason) = &content.failure {
            stored.failures += 1;
            report_error(config, path, reason, session);
        }
        if let Some((content_hash, tokens)) = &content.clone_tokens {
            codemap_clones::store_tokens(db, content_hash, tokens)?;
        }
        match store(path, Some(&content.rows)) {
            Err(error) if error.sqlite_error_code() == Some(ErrorCode::ConstraintViolation) => {
                report_error(config, path, &error.to_string(), session);
            }
            added => added?,
        }
        stored.files += 1;
    }
    session.phases.enter(Phase::Other);
    Ok(stored)
}

fn report_error(config: &Config, path: &str, reason: &str, session: &mut Session) {
    session.note(format!("  Parse error in {path}: {reason}"));
    log_error(config, path, reason, session);
}

fn log_error(config: &Config, path: &str, reason: &str, session: &Session) {
    if !session.may_write_files() {
        return;
    }
    let line = reason.replace(['\t', '\n'], " ");
    let line = format!("{}\t{path}\t{line}\n", js::iso_time(now()));
    let log = config.state_dir.join("errors.log");
    // The index says the same, so it goes on without the log.
    drop(state::append_own(&log, &line));
}

pub(crate) fn threads() -> usize {
    let wanted = positive_number("CODEMAP_PARSE_WORKERS").and_then(|count| count.try_into().ok());
    let available = thread::available_parallelism().map_or(4, usize::from);
    wanted.map_or_else(|| available.clamp(2, MAX_THREADS), |count: usize| count.min(32))
}

fn content_of(
    config: &Config,
    path: &str,
    python: Option<&Arc<PythonProject>>,
    finished: Finished<Result<Content, Unreadable>>,
) -> Result<Content, Unreadable> {
    let wants = &Wants { clone_tokens: false, python: python.cloned(), previews: config.previews };
    match finished {
        Finished::Read(content) => content,
        Finished::Crashed(_) => {
            let parser =
                language_of(path, "", config.previews).0.map_or("parser", Language::parser);
            read(
                &config.root,
                path,
                Attempt::Crashed(&format!("the {parser} crashed on this file")),
                wants,
            )
        }
        Finished::TimedOut(limit) => {
            let failure = format!("parse timed out after {}ms", limit.as_millis());
            read(&config.root, path, Attempt::TimedOut(&failure), wants)
        }
    }
}
