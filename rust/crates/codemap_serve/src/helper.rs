//! Long work that a server gives to a program of its own.
//!
//! A parser that crashes on a file ends that program and not the server, its
//! memory goes back to the system, and a server that ends can stop it at once.

use std::env;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{self, Child, ChildStdin, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use codemap_index::{Memory, Part, Running};
use codemap_project::config::UserConfig;
use codemap_project::git::Identity;
use codemap_project::{Config, Refusal, program};
use serde::Deserialize;
use serde_json::json;

use crate::answer::Failure;
use crate::checkout::Call;
use crate::log;
use crate::runs::{self, Runs};

/// How often a waiting call looks around.
const LOOK: Duration = Duration::from_millis(50);

/// Does one piece of work at a time.
#[derive(Debug)]
pub(crate) struct Helper {
    runs: Arc<Runs>,
    /// Without this there is nothing to do any more, so a run ends at once. What it
    /// writes would keep Git from deleting the folder.
    needs: Option<Identity>,
    /// It takes over what the runs have looked at.
    memory: Option<Arc<Memory>>,
    shared: Arc<Shared>,
}

/// With the thread that listens to the run.
#[derive(Debug)]
struct Shared {
    state: Mutex<State>,
    has_ended: Condvar,
}

#[derive(Debug)]
struct State {
    run: Option<Run>,
    /// A run that has done its work, and now writes down what it looked at.
    handing_over: Option<HandingOver>,
    /// How many runs have ended. A call that waits compares it.
    ended: u64,
    /// What the last one of them was given.
    last: Option<Given>,
    outcome: Outcome,
    is_stopped: bool,
}

impl State {
    const NEW: Self = Self {
        run: None,
        handing_over: None,
        ended: 0,
        last: None,
        outcome: Ok(Ok(String::new())),
        is_stopped: false,
    };

    /// Ends the run that is going on, and gives its number.
    fn kill(&mut self) -> Option<u32> {
        self.stop_handing_over();
        let mut run = self.run.take()?;
        drop(run.child.kill());
        drop(run.child.wait());
        Some(run.child.id())
    }

    /// The index stays, so only the next look takes longer.
    fn stop_handing_over(&mut self) {
        if let Some(mut last) = self.handing_over.take() {
            drop(last.child.kill());
            drop(last.child.wait());
        }
    }

    /// The run has done its work.
    fn end(&mut self, given: Given, outcome: Outcome) {
        self.outcome = outcome;
        self.last = Some(given);
        self.ended += 1;
    }
}

/// What the last run said, or the reason that it gave for not doing its work.
/// The outer error is a run that crashed.
type Outcome = Result<Result<String, String>, String>;

/// What a run does, and since when.
#[derive(Debug)]
struct Given {
    began: Instant,
    work: String,
}

#[derive(Debug)]
struct HandingOver {
    child: Child,
    _input: ChildStdin,
    /// Which run it was
    number: u64,
}

#[derive(Debug)]
struct Run {
    child: Child,
    given: Given,
    /// The run ends when this is closed.
    input: ChildStdin,
    _turn: runs::Run,
}

/// What a helper does, with the settings that count for it. It never loads the
/// config itself: that could be a program of a change that nobody has read.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Work<'a> {
    pub(crate) command: &'a [&'a str],
    pub(crate) config: &'a Config,
    /// The files that are enough. Nothing for all of them.
    pub(crate) part: Option<&'a Part>,
    /// Whether somebody will ask again soon. Then the run hands over what it has
    /// looked at.
    pub(crate) hands_over: bool,
}

impl Work<'_> {
    /// What the program reads.
    fn order(&self) -> String {
        json!({ "settings": self.config.user, "part": self.part, "hands_over": self.hands_over })
            .to_string()
    }

    /// Two with the same name do the same.
    fn name(&self) -> String {
        format!("{:?} {}", self.command, Self { hands_over: false, ..*self }.order())
    }
}

/// A run that ended by itself.
pub(crate) struct Done {
    /// What it said, or the reason that it gave for not doing its work
    pub(crate) said: Result<String, String>,
    /// Whether it began after this call came in, and did what this call wants. Then it
    /// has seen every edit from before the call, whoever started it.
    pub(crate) is_enough: bool,
}

impl Helper {
    pub(crate) fn new(
        runs: &Arc<Runs>,
        needs: Option<Identity>,
        memory: Option<Arc<Memory>>,
    ) -> Self {
        let shared = Shared { state: Mutex::new(State::NEW), has_ended: Condvar::new() };
        Self { runs: Arc::clone(runs), needs, memory, shared: Arc::new(shared) }
    }

    /// Waits for the run that is going on, or for a new one. `not_yet` says how
    /// far it is when the call can't wait any longer. A crash is an error only for
    /// the call that the run began with, because the others can try it again.
    pub(crate) fn run(
        &self,
        work: Work,
        call: &Call,
        not_yet: impl FnOnce() -> String,
    ) -> Result<Done, Failure> {
        let wanted = work.name();
        let mut state = self.shared.state();
        let before = state.ended;
        let mut has_begun = state.run.is_some();
        let mut is_own = false;
        let mut waiting = None;
        loop {
            if call.stop.is_set() || state.is_stopped {
                return Err(Failure::cancelled());
            }
            if self.needs.as_ref().is_some_and(|needs| !needs.is_there()) {
                let reason = format!("codemap: {} is gone.", work.config.root.display());
                if let Some(run) = state.kill() {
                    Running::forget(&work.config.state_dir, run);
                    state.outcome = Ok(Err(reason.clone()));
                    state.ended += 1;
                }
                drop(state);
                self.shared.has_ended.notify_all();
                return Err(Failure::new(400, reason));
            }
            if !has_begun && state.ended == before {
                if state.run.is_some() {
                    has_begun = true;
                } else if let Some(turn) = self.runs.begin(call.is_question) {
                    self.start(&mut state, work, turn)?;
                    (has_begun, is_own) = (true, true);
                } else if call.is_question && waiting.is_none() {
                    waiting = Some(self.runs.wait());
                }
                if has_begun {
                    waiting = None;
                }
            }
            if state.ended > before {
                let is_enough = is_own
                    || state
                        .last
                        .as_ref()
                        .is_some_and(|last| last.began > call.stop.since && last.work == wanted);
                return match state.outcome.clone() {
                    Ok(said) => Ok(Done { said, is_enough }),
                    Err(reason) if is_own => Err(Failure::new(500, reason)),
                    Err(reason) => Ok(Done { said: Err(reason), is_enough: false }),
                };
            }
            if Instant::now() >= call.deadline {
                return Err(Failure::new(503, not_yet()));
            }
            state = self
                .shared
                .has_ended
                .wait_timeout(state, LOOK)
                .map_or_else(|poisoned| poisoned.into_inner().0, |(state, _)| state);
        }
    }

    /// Waits until no run is going on, for somebody who has time.
    pub(crate) fn wait_for_rest(&self) {
        self.wait_while(|state| state.run.is_some() || state.handing_over.is_some());
    }

    /// Waits until the last run has handed over what it looked at. To look again would
    /// take longer.
    pub(crate) fn wait_for_what_it_saw(&self, call: &Call) {
        self.wait_while(|state| {
            state.handing_over.is_some() && !call.stop.is_set() && Instant::now() < call.deadline
        });
    }

    fn wait_while(&self, goes_on: impl Fn(&State) -> bool) {
        let is_needed = || self.needs.as_ref().is_none_or(Identity::is_there);
        let mut state = self.shared.state();
        while goes_on(&state) && !state.is_stopped && is_needed() {
            state = self
                .shared
                .has_ended
                .wait_timeout(state, LOOK)
                .map_or_else(|poisoned| poisoned.into_inner().0, |(state, _)| state);
        }
        drop(state);
    }

    fn start(&self, state: &mut State, work: Work, turn: runs::Run) -> Result<(), Failure> {
        state.stop_handing_over();
        let Work { command, config, hands_over, .. } = work;
        let given = Given { began: Instant::now(), work: work.name() };
        let started = env::current_exe().and_then(|program| {
            program::command(program)
                .args([Path::new("--root"), &config.root])
                .args([Path::new("--state-dir"), &config.state_dir])
                .args(command)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
        });
        let mut child = started.map_err(|error| {
            Failure::new(500, format!("The index can't be made, because codemap doesn't start: {error}. After an update of codemap, restart this server."))
        })?;
        let pipes = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let (Some(mut input), Some(output), Some(errors)) = pipes else {
            unreachable!("all of them are pipes");
        };
        let order = work.order();
        // If it has ended already, its exit says more than this.
        drop(writeln!(input, "{order}"));
        state.run = Some(Run { child, given, input, _turn: turn });
        let shared = Arc::clone(&self.shared);
        let memory = self.memory.clone();
        let takes_over = hands_over.then(|| config.clone());
        thread::spawn(move || shared.follow(errors, output, memory.as_deref(), takes_over));
        Ok(())
    }

    /// Ends the run that is going on, for good. Gives its number.
    pub(crate) fn stop(&self) -> Option<u32> {
        let mut state = self.shared.state();
        state.is_stopped = true;
        let run = state.kill();
        drop(state);
        self.shared.has_ended.notify_all();
        run
    }
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Passes on what the run says, until it ends. If it fails, its last line is
    /// the reason, and whoever waits for it says that.
    ///
    /// With `takes_over`, the settings of the run, it says in its first line what it did,
    /// and in a second one what it has looked at. Nobody waits for that one here.
    fn follow(
        &self,
        errors: impl Read + Send + 'static,
        output: impl Read,
        memory: Option<&Memory>,
        takes_over: Option<Config>,
    ) {
        let errors = thread::spawn(move || {
            let mut last: Option<String> = None;
            for line in BufReader::new(errors).lines().map_while(Result::ok) {
                last.replace(line).iter().for_each(log);
            }
            last
        });
        let mut output = BufReader::new(output);
        let mut said = String::new();
        if let Some(config) = takes_over {
            drop(output.read_line(&mut said));
            if said.ends_with('\n') {
                let number = self.has_done(said, memory);
                let mut handed = String::new();
                drop(output.read_to_string(&mut handed));
                if let Some((memory, _)) = memory.zip(number) {
                    memory.take_over(&config, &handed);
                }
                errors.join().ok().flatten().iter().for_each(log);
                let mut state = self.state();
                if state.handing_over.as_ref().map(|run| run.number) == number {
                    state.stop_handing_over();
                }
                drop(state);
                return self.has_ended.notify_all();
            }
        }
        drop(output.read_to_string(&mut said));
        let last = errors.join().ok().flatten();
        let mut state = self.state();
        let Some(mut run) = state.run.take() else { return };
        let outcome = match run.child.wait() {
            Ok(status) if status.success() => {
                last.iter().for_each(log);
                forget_if_idle(&said, memory);
                Ok(Ok(said))
            }
            Ok(status) => match last {
                Some(reason) if status.code() == Some(1) => Ok(Err(reason)),
                last => {
                    let last = last.map_or_else(String::new, |line| format!(" {line}"));
                    Err(format!("The index run stopped early ({status}).{last}"))
                }
            },
            Err(error) => Err(error.to_string()),
        };
        state.end(run.given, outcome);
        drop(state);
        self.has_ended.notify_all();
    }

    /// The index is up to date, and the program goes on. Gives the number of the run,
    /// or nothing if somebody has ended it.
    fn has_done(&self, said: String, memory: Option<&Memory>) -> Option<u64> {
        forget_if_idle(&said, memory);
        let mut state = self.state();
        let Run { child, given, input, .. } = state.run.take()?;
        state.end(given, Ok(Ok(said)));
        let number = state.ended;
        state.handing_over = Some(HandingOver { child, _input: input, number });
        drop(state);
        self.has_ended.notify_all();
        Some(number)
    }
}

/// The run had nothing to do, although a file has another time.
fn forget_if_idle(said: &str, memory: Option<&Memory>) {
    if let Some(memory) = memory.filter(|_| said.trim_ascii().is_empty()) {
        memory.forget();
    }
}

/// What a server tells the program that it starts, on one line.
#[derive(Debug, Deserialize)]
pub struct Order {
    pub settings: UserConfig,
    pub part: Option<Part>,
    /// After the line that says what it did, one with what it has looked at
    #[serde(default)]
    pub hands_over: bool,
}

/// For the program that a server started. It ends with the server, however that ends, because
/// then its input is closed.
pub fn work_from_server() -> Result<Order, Refusal> {
    let mut line = String::new();
    let read = io::stdin().read_line(&mut line).map_err(|error| error.to_string());
    let order = read.and_then(|_| serde_json::from_str(&line).map_err(|error| error.to_string()));
    let order = order.map_err(|error| {
        Refusal(format!("codemap: only a server starts this command ({error})."))
    })?;
    thread::spawn(|| {
        let mut nothing = [0; 64];
        let mut input = io::stdin().lock();
        while input.read(&mut nothing).is_ok_and(|read| read > 0) {}
        #[expect(clippy::exit, reason = "the work itself is on another thread")]
        process::exit(1);
    });
    Ok(order)
}
