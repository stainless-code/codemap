//! The index of a server: made while the server already answers, and opened
//! for each call.
//!
//! A run is a program of its own. A parser that crashes on a file ends the run
//! and not the server, the memory of the run goes back to the system, and a
//! server that ends can stop it at once.

use std::env;
use std::io::{BufRead, BufReader};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use codemap_answers::{self as answers, AutoIndexed, Unusable};
use codemap_index::Running;
use codemap_project::Config;

use crate::answer::Failure;
use crate::log;
use crate::server::Call;

/// Clients of MCP often give up after 60 s.
pub(crate) const PATIENCE: Duration = Duration::from_secs(20);
/// How often a waiting call looks around.
const LOOK: Duration = Duration::from_millis(50);

/// Why a call got no index.
type Refused<T> = Result<T, Failure>;

#[derive(Debug)]
pub(crate) struct Index {
    /// The command line of a run, without the program
    command: Vec<String>,
    state: Mutex<State>,
    run_ended: Condvar,
}

#[derive(Debug, Default)]
struct State {
    run: Option<Run>,
    /// How many runs have ended. A call that waits compares it.
    ended: u64,
    /// Why the last run failed
    failure: Option<String>,
    is_stopped: bool,
}

#[derive(Debug)]
struct Run {
    child: Child,
    /// The run ends when this is closed.
    _input: ChildStdin,
}

impl Index {
    pub(crate) fn new(command: Vec<String>) -> Self {
        Self { command, state: Mutex::default(), run_ended: Condvar::new() }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The index for an answer. Makes a new one if there is none that can
    /// answer, unless the config forbids it.
    pub(crate) fn open(
        &'static self,
        config: &Config,
        reader: &str,
        call: &Call,
    ) -> Refused<answers::Index> {
        let started = Instant::now();
        let mut has_waited = false;
        loop {
            let problem = match answers::Index::open(config, reader) {
                Ok(mut index) => {
                    call.stop.ends_queries_of(&index.db);
                    if has_waited {
                        let files = index.freshness.coverage.indexed_files;
                        let elapsed_ms = millis(started.elapsed());
                        index.freshness.auto_indexed =
                            Some(AutoIndexed { mode: "full", files, elapsed_ms });
                    }
                    return Ok(index);
                }
                Err(problem) => problem,
            };
            if matches!(problem, Unusable::Old)
                && let Some(newer) = newer_version(config)
            {
                return Err(newer);
            }
            let is_curable = !matches!(problem, Unusable::Unreadable { .. });
            if !is_curable || !config.auto_index {
                return Err(Failure::new(400, problem.to_string()));
            }
            self.wait_for_run(config, call)?;
            has_waited = true;
        }
    }

    /// Starts to make the index if there is none that can answer.
    pub(crate) fn prepare(&'static self, config: &Config) {
        let is_missing = matches!(
            answers::Index::open(config, ""),
            Err(Unusable::Absent | Unusable::Old | Unusable::Unfinished)
        );
        if is_missing && config.auto_index && newer_version(config).is_none() {
            let mut state = self.state();
            if let Err(Failure { message, .. }) = self.start(&mut state) {
                log(format!("codemap: {message}"));
            }
        }
    }

    fn wait_for_run(&'static self, config: &Config, call: &Call) -> Refused<()> {
        let mut state = self.state();
        self.start(&mut state)?;
        let before = state.ended;
        loop {
            if call.stop.is_set() || state.is_stopped {
                return Err(Failure::new(500, "The call was cancelled."));
            }
            if state.ended > before {
                return state
                    .failure
                    .clone()
                    .map_or(Ok(()), |reason| Err(Failure::new(500, reason)));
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

    fn start(&'static self, state: &mut State) -> Refused<()> {
        if state.run.is_some() || state.is_stopped {
            return Ok(());
        }
        let started = env::current_exe().and_then(|program| {
            Command::new(program)
                .args(&self.command)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
        });
        let mut child = started.map_err(|error| {
            Failure::new(500, format!("The index can't be made, because codemap doesn't start: {error}. After an update of codemap, restart this server."))
        })?;
        let (Some(input), Some(errors)) = (child.stdin.take(), child.stderr.take()) else {
            unreachable!("both are pipes");
        };
        state.run = Some(Run { child, _input: input });
        thread::spawn(move || self.follow(BufReader::new(errors)));
        Ok(())
    }

    /// Passes on what the run says, until it ends.
    fn follow(&self, errors: impl BufRead) {
        let mut last = None;
        for line in errors.lines().map_while(Result::ok) {
            log(&line);
            last = Some(line);
        }
        let mut state = self.state();
        let Some(mut run) = state.run.take() else { return };
        let status = run.child.wait();
        state.failure = match status {
            Ok(status) if status.success() => None,
            Ok(status) => {
                Some(last.unwrap_or_else(|| format!("The index run stopped early ({status}).")))
            }
            Err(error) => Some(error.to_string()),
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
