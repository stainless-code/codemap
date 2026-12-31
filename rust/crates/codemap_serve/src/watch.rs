//! Keeps the index up to date while nobody asks, so that the next question
//! finds nothing to do. A question still looks at the files itself: a system
//! can report a change late, or not at all.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use codemap_index::{AutoIndexed, Freshness, has_index};
use codemap_project::git::{self, Identity};
use codemap_project::{Refusal, program, state};
use codemap_watch::{Bell, End, Pace, Watcher};

use crate::index::Index;
use crate::life;
use crate::log;
use crate::runs::Runs;
use crate::settings::{Place, Settings};

/// After a look that found nothing, the pause is this many times as long.
const REST: u32 = 10;
const LONGEST_REST: Duration = Duration::from_secs(5);
/// After a look that failed. It doubles each time, for what stays broken.
const FIRST_PAUSE: Duration = Duration::from_secs(1);
const LONGEST_PAUSE: Duration = Duration::from_mins(5);
/// A client often asks as soon as the server has started. Then only the question looks.
const TIME_TO_ASK: Duration = Duration::from_millis(250);
/// The watcher can notice that somebody deletes a folder before it is gone.
const TIME_TO_DELETE: Duration = Duration::from_secs(1);

/// How somebody follows the files.
#[derive(Clone, Debug)]
pub(crate) struct Follow {
    /// Waits this long until the files are quiet.
    pub(crate) quiet: Duration,
    /// What the lines in the log begin with.
    pub(crate) label: String,
    /// Only failures are in the log.
    pub(crate) is_silent: bool,
    /// Once this isn't there any more, it ends and says nothing.
    pub(crate) ends_without: Option<Identity>,
    /// Somebody has started it only for the index, so it may make the state folder
    /// again. Otherwise that waits for the next question.
    pub(crate) makes_folder: bool,
}

/// What the watcher of a working tree does right now.
#[derive(Debug, Default)]
pub(crate) struct Watch {
    bell: Arc<Bell>,
    is_active: AtomicBool,
    is_updating: AtomicBool,
}

impl Watch {
    /// `has_looked` says that the answer comes from the files as they are now,
    /// whatever the watcher still has to do.
    pub(crate) fn describe(&self, freshness: &mut Freshness, has_looked: bool) {
        freshness.watch_active = self.is_active.load(Ordering::Acquire);
        if has_looked || !freshness.watch_active {
            return;
        }
        let (files, is_waiting) = self.bell.pending();
        freshness.pending_paths = files;
        freshness.reindex_in_flight = self.is_updating.load(Ordering::Acquire);
        freshness.pending_sync = is_waiting || freshness.reindex_in_flight;
        if freshness.pending_sync {
            freshness.warn();
        }
    }

    /// Nobody needs it any more.
    pub(crate) fn end(&self) {
        self.bell.close();
    }

    pub(crate) fn has_ended(&self) -> bool {
        self.bell.is_closed()
    }

    /// Goes on until somebody ends it, or nobody can watch any more.
    pub(crate) fn follow(&self, index: &Index, settings: &Settings, follow: &Follow) {
        let Follow { quiet, label, is_silent, ends_without, makes_folder } = follow;
        let is_over = || {
            self.bell.is_closed()
                || ends_without.as_ref().is_some_and(|checkout| !checkout.is_there())
        };
        let say = |line: String| {
            if !*is_silent {
                log(format!("{label}: {line}"));
            }
        };
        // One that is about to be deleted fails too, but only once.
        let patience = u32::from(ends_without.is_some());
        let mut problem = None;
        let mut failures = 0;
        let mut pause = FIRST_PAUSE;
        let mut update = |watcher: Option<&Watcher>, first: bool| {
            let started = Instant::now();
            // Nobody has asked, so the config of a new branch doesn't run.
            let done =
                settings.without_running().map_err(|Refusal(reason)| reason).and_then(|config| {
                    if *makes_folder && !config.state_dir.is_dir() && !is_over() {
                        state::prepare_in(&config.root, &config.state_dir)
                            .map_err(|Refusal(reason)| reason)?;
                    }
                    if !config.state_dir.is_dir() {
                        return Ok(None);
                    }
                    index.follow_files(&config).map_err(|failure| failure.message)
                });
            let took = started.elapsed();
            if is_over() {
                return self.end();
            }
            match done {
                Ok(done) => {
                    problem = None;
                    pause = FIRST_PAUSE;
                    match done {
                        _ if first => {
                            say(format!("prime catch-up indexed in {}ms", took.as_millis()));
                        }
                        Some(AutoIndexed { files, elapsed_ms, .. }) => {
                            say(format!("reindex {files} file(s) in {elapsed_ms}ms"));
                        }
                        None => {
                            if let Some(watcher) = watcher {
                                watcher.learn_what_is_ignored();
                            }
                            self.bell.rest((took * REST).min(LONGEST_REST));
                        }
                    }
                }
                Err(reason) => {
                    // It stays the same until somebody does something about it.
                    failures = if problem.as_ref() == Some(&reason) { failures + 1 } else { 0 };
                    if failures == patience {
                        log(format!("{label}: reindex failed — {reason}"));
                    }
                    problem = Some(reason);
                    self.bell.rest(LONGEST_REST);
                    self.bell.ring_again_after((took * REST).clamp(pause, LONGEST_PAUSE));
                    pause = (pause * 2).min(LONGEST_PAUSE);
                }
            }
        };

        let config = match settings.without_running() {
            Ok(config) => config,
            Err(Refusal(reason)) => return log(format!("{label}: {reason}")),
        };
        let watching = codemap_watch::watch(&config, &self.bell);
        if has_index(&config.database) {
            thread::sleep(TIME_TO_ASK);
        }
        self.update_with(|| update(watching.as_ref().ok(), true));
        let lock = git::folder_of_repository(&config.root).map(|folder| folder.join("index.lock"));
        let is_git_at_work = || lock.as_ref().is_some_and(|lock| lock.exists());
        let end = watching.map_or_else(End::Failed, |watcher| {
            self.is_active.store(true, Ordering::Release);
            loop {
                if let Err(end) = self.bell.wait(Pace::after(*quiet), is_git_at_work) {
                    break end;
                }
                if is_over() {
                    break End::Closed;
                }
                self.update_with(|| update(Some(&watcher), false));
            }
        });
        self.is_active.store(false, Ordering::Release);
        if let End::Failed(reason) = end {
            if ends_without.is_some() {
                thread::sleep(TIME_TO_DELETE);
            }
            if is_over() {
                return;
            }
            log(format!(
                "{label}: the file watcher failed: {reason}. Changes may no longer be picked up in the background, as with --no-watch. Restart codemap to watch again."
            ));
        }
    }

    fn update_with(&self, update: impl FnOnce()) {
        self.is_updating.store(true, Ordering::Release);
        update();
        self.is_updating.store(false, Ordering::Release);
    }
}

#[derive(Clone, Copy, Debug)]
pub struct WatchOptions {
    /// Waits this long until the files are quiet.
    pub quiet: Duration,
    pub is_silent: bool,
}

/// `codemap watch`: goes on until somebody ends it.
pub fn run(place: Place, options: WatchOptions) -> Result<(), Refusal> {
    const LABEL: &str = "codemap watch";
    let WatchOptions { quiet, is_silent } = options;
    program::leave_this_folder();
    let settings = Settings::load(place)?;
    let project = Identity::of_second_worktree(&settings.place.root);
    let index = Arc::new(Index::new(&Arc::new(Runs::default()), project.clone()));
    if !is_silent {
        let root = settings.place.root.display();
        log(format!("{LABEL}: watching {root} (debounce {}ms)", quiet.as_millis()));
    }
    let state_dir = settings.place.state_dir.clone();
    let watched = Arc::clone(&index);
    life::on_signal(move |signal| {
        if !is_silent {
            log(format!("{LABEL}: {signal} received, shutting down..."));
        }
        // An update is one transaction. The next look does what is left.
        index.stop(&state_dir);
        life::leave();
    });
    let follow = Follow {
        quiet,
        label: LABEL.to_owned(),
        is_silent,
        ends_without: project,
        makes_folder: true,
    };
    watched.watch.follow(&watched, &settings, &follow);
    Err(Refusal(format!("{LABEL}: nothing is watched any more.")))
}
