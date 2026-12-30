//! The index of a server: made while the server already answers, and opened
//! for each call.
//!
//! A run is a program of its own. A parser that crashes on a file ends the run
//! and not the server, the memory of the run goes back to the system, and a
//! server that ends can stop it at once.

use std::env;
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use codemap_db::rusqlite::{self, Connection};
use codemap_index::{
    AutoIndexed, Freshness, Need, Opened, Problem, Running, open_current, open_if_current,
};
use codemap_project::Config;
use serde_json::Value;

use crate::answer::Failure;
use crate::log;
use crate::server::Call;

/// Clients of MCP often give up after 60 s.
pub(crate) const PATIENCE: Duration = Duration::from_secs(20);
/// For another program that writes the index.
const WRITE_PATIENCE: Duration = Duration::from_secs(5);
/// How often a waiting call looks around.
const LOOK: Duration = Duration::from_millis(50);

/// The index for one answer.
pub(crate) struct Open {
    pub(crate) db: Connection,
    pub(crate) freshness: Freshness,
    /// Whether the freshness says more than that all is well.
    pub(crate) has_news: bool,
}

impl Open {
    pub(crate) fn news(&self) -> Option<&Freshness> {
        self.has_news.then_some(&self.freshness)
    }
}

type Refusable<T> = Result<T, Failure>;

#[derive(Debug)]
pub(crate) struct Index {
    /// The command line of a run, without the program
    command: Vec<String>,
    state: Mutex<State>,
    run_ended: Condvar,
}

#[derive(Debug)]
struct State {
    run: Option<Run>,
    /// How many runs have ended. A call that waits compares it.
    ended: u64,
    /// What came out of the last run
    outcome: Outcome,
    is_stopped: bool,
}

impl State {
    const NEW: Self = Self { run: None, ended: 0, outcome: Ok(None), is_stopped: false };
}

/// What a run did, or why it failed.
type Outcome = Result<Option<AutoIndexed>, String>;

#[derive(Debug)]
struct Run {
    child: Child,
    /// The run ends when this is closed.
    _input: ChildStdin,
}

impl Index {
    pub(crate) fn new(command: Vec<String>) -> Self {
        Self { command, state: Mutex::new(State::NEW), run_ended: Condvar::new() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The index for an answer, up to date unless the config forbids that.
    pub(crate) fn open(
        &'static self,
        config: &Config,
        need: &Need,
        call: &Call,
    ) -> Refusable<Open> {
        let mut auto_indexed = None;
        let mut need = *need;
        loop {
            if let Some(newer) = newer_version(config) {
                return Err(newer);
            }
            let opened = if config.auto_index && !need.no_update {
                let db = open_if_current(config, &need).map_err(|problem| failure_of(&problem))?;
                db.map(|db| Opened { db, freshness: None })
            } else {
                Some(
                    open_current(config, &need, &mut |_| {})
                        .map_err(|problem| failure_of(&problem))?,
                )
            };
            if let Some(Opened { mut db, freshness }) = opened {
                let broken = |error: rusqlite::Error| failure_of(&error.into());
                call.stop.ends_queries_of(&mut db).map_err(broken)?;
                let has_news = freshness.is_some() || auto_indexed.is_some();
                let freshness = match freshness {
                    Some(freshness) => freshness,
                    None => Freshness::read(&db, config).map_err(broken)?,
                };
                let freshness = Freshness { auto_indexed, ..freshness };
                return Ok(Open { db, freshness, has_news });
            }
            let started = Instant::now();
            let (run, is_own) = self.wait_for_run(config, call)?;
            // A run that was going on may have read a file before its last edit.
            need.no_update = is_own;
            auto_indexed =
                run.map(|run| AutoIndexed { elapsed_ms: millis(started.elapsed()), ..run });
        }
    }

    /// The index as it is, for what doesn't depend on the files. Makes one only
    /// if there is none that can be read.
    pub(crate) fn open_any(
        &'static self,
        config: &Config,
        reader: &str,
        call: &Call,
    ) -> Refusable<Open> {
        if let Some(newer) = newer_version(config) {
            return Err(newer);
        }
        let need = Need { reader, churn: false, no_update: true };
        match open_current(config, &need, &mut |_| {}) {
            Ok(Opened { db, freshness }) => {
                let freshness = freshness.map_or_else(|| Freshness::read(&db, config), Ok);
                let freshness = freshness.map_err(|error| failure_of(&error.into()))?;
                Ok(Open { db, freshness, has_news: false })
            }
            Err(Problem::Refusal(_)) if config.auto_index => {
                self.open(config, &Need { no_update: false, ..need }, call)
            }
            Err(problem) => Err(failure_of(&problem)),
        }
    }

    /// Brings the index up to date before somebody asks.
    pub(crate) fn prepare(&'static self, config: &Config) {
        if !config.auto_index || newer_version(config).is_some() {
            return;
        }
        let started = self.start(&mut self.state());
        if let Err(Failure { message, .. }) = started {
            log(format!("codemap: {message}"));
        }
    }

    /// What the run did, and whether it began after the call.
    fn wait_for_run(
        &'static self,
        config: &Config,
        call: &Call,
    ) -> Refusable<(Option<AutoIndexed>, bool)> {
        let mut state = self.state();
        let is_own = state.run.is_none();
        self.start(&mut state)?;
        let before = state.ended;
        loop {
            if call.stop.is_set() || state.is_stopped {
                return Err(Failure::new(500, "The call was cancelled."));
            }
            if state.ended > before {
                let outcome = state.outcome.clone();
                return outcome
                    .map(|run| (run, is_own))
                    .map_err(|reason| Failure::new(500, reason));
            }
            if Instant::now() >= call.deadline {
                return Err(Failure::new(503, still_building(config)));
            }
            state = self
                .run_ended
                .wait_timeout(state, LOOK)
                .map_or_else(|poisoned| poisoned.into_inner().0, |(state, _)| state);
        }
    }

    /// Starts a run, unless one is going on.
    fn start(&'static self, state: &mut State) -> Refusable<()> {
        if state.run.is_some() || state.is_stopped {
            return Ok(());
        }
        let started = env::current_exe().and_then(|program| {
            Command::new(program)
                .args(&self.command)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
        });
        let mut child = started.map_err(|error| {
            Failure::new(500, format!("The index can't be made, because codemap doesn't start: {error}. After an update of codemap, restart this server."))
        })?;
        let pipes = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let (Some(input), Some(output), Some(errors)) = pipes else {
            unreachable!("all of them are pipes");
        };
        state.run = Some(Run { child, _input: input });
        thread::spawn(move || self.follow(BufReader::new(errors), output));
        Ok(())
    }

    /// Passes on what the run says, until it ends.
    fn follow(&self, errors: impl BufRead, mut output: impl Read) {
        let mut last = None;
        for line in errors.lines().map_while(Result::ok) {
            log(&line);
            last = Some(line);
        }
        let mut report = String::new();
        drop(output.read_to_string(&mut report));
        let mut state = self.state();
        let Some(mut run) = state.run.take() else { return };
        state.outcome = match run.child.wait() {
            Ok(status) if status.success() => Ok(read_report(&report)),
            Ok(status) => {
                Err(last.unwrap_or_else(|| format!("The index run stopped early ({status}).")))
            }
            Err(error) => Err(error.to_string()),
        };
        state.ended += 1;
        drop(state);
        self.run_ended.notify_all();
    }

    /// Ends the run that is going on, for good.
    pub(crate) fn stop(&self, config: &Config) {
        let mut state = self.state();
        state.is_stopped = true;
        if let Some(mut run) = state.run.take() {
            drop(run.child.kill());
            drop(run.child.wait());
            Running::forget(&config.state_dir, run.child.id());
        }
        drop(state);
        self.run_ended.notify_all();
    }
}

/// A run says on stdout what it did, or nothing if there was nothing to do.
fn read_report(report: &str) -> Option<AutoIndexed> {
    let report: Value = serde_json::from_str(report).ok()?;
    let mode = ["full", "incremental"].into_iter().find(|mode| report["mode"] == *mode)?;
    let files = usize::try_from(report["files"].as_u64()?).ok()?;
    Some(AutoIndexed { mode, files, elapsed_ms: report["elapsed_ms"].as_u64()? })
}

fn failure_of(problem: &Problem) -> Failure {
    let status = if matches!(problem, Problem::Refusal(_)) { 400 } else { 500 };
    Failure::new(status, problem.to_string())
}

fn still_building(config: &Config) -> String {
    let progress = Running::find(&config.state_dir).and_then(|run| {
        let (done, total) = run.files?;
        Some(format!(": {done} of {total} files after {} s", run.seconds))
    });
    format!(
        "The index is being built{}. Repeat the same call in a few seconds.",
        progress.unwrap_or_default()
    )
}

/// For the tables that aren't made from the files.
pub(crate) fn to_write(config: &Config) -> Refusable<Connection> {
    if let Some(newer) = newer_version(config) {
        return Err(newer);
    }
    let open = || {
        let db = codemap_db::open(&config.database)?;
        db.busy_timeout(WRITE_PATIENCE)?;
        Ok(db)
    };
    open().map_err(|error: rusqlite::Error| failure_of(&error.into()))
}

/// Two servers of different versions would take turns in writing the index
/// anew. So the older one stays away from it.
fn newer_version(config: &Config) -> Option<Failure> {
    let db = codemap_db::open_read_only(&config.database).ok()?;
    let version: u32 = codemap_db::meta(&db, "schema_version").ok()??.parse().ok()?;
    let own: u32 = codemap_db::SCHEMA_VERSION.trim_ascii().parse().expect("a number");
    (version > own).then(|| {
        Failure::new(400, format!(
            "A newer version of codemap wrote the index (schema {version}, this server knows {own}). Restart this server with the newer version. To go back to this one, run `codemap --full` with it."
        ))
    })
}

fn millis(elapsed: Duration) -> u64 {
    u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
}
