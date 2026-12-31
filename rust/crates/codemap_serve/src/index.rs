//! The index of a server: made while the server already answers, and opened
//! for each call.

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use codemap_commits::Base;
use codemap_db::rusqlite::{self, Connection};
use codemap_index::{
    AutoIndexed, Choose, Freshness, KnownFiles, Memory, Need, Opened, Part, Problem, Running,
    has_index, has_whole_index, open_current, open_if_current, open_only_imports, open_part,
};
use codemap_project::git::Identity;
use codemap_project::{Config, Refusal};
use serde_json::Value;

use crate::answer::Failure;
use crate::checkout::Call;
use crate::helper::{Done, Helper, Work};
use crate::runs::Runs;
use crate::watch::Watch;

/// Clients of MCP often give up after 60 s.
pub(crate) const PATIENCE: Duration = Duration::from_secs(20);
/// For another program that writes the index.
const WRITE_PATIENCE: Duration = Duration::from_secs(5);

/// The hidden commands that a server starts. The second one takes a commit.
pub const INDEX: &str = "index-for-server";
pub const BASE_INDEX: &str = "base-index-for-server";

/// The index for one answer.
pub(crate) struct Open {
    pub(crate) db: Connection,
    pub(crate) freshness: Freshness,
    /// Whether the freshness says more than that all is well.
    pub(crate) has_news: bool,
    pub(crate) files: KnownFiles,
}

impl Open {
    pub(crate) fn news(&self) -> Option<&Freshness> {
        self.has_news.then_some(&self.freshness)
    }
}

type Refusable<T> = Result<T, Failure>;

#[derive(Debug)]
pub(crate) struct Index {
    run: Helper,
    /// For the index of another commit
    base_run: Helper,
    pub(crate) watch: Watch,
    memory: Arc<Memory>,
    last_question: Mutex<Option<Instant>>,
}

impl Index {
    /// Runs end without `needs`.
    pub(crate) fn new(runs: &Arc<Runs>, needs: Option<Identity>) -> Self {
        let memory = Arc::new(Memory::default());
        Self {
            run: Helper::new(runs, needs.clone(), Some(Arc::clone(&memory))),
            base_run: Helper::new(runs, needs, None),
            watch: Watch::default(),
            memory,
            last_question: Mutex::default(),
        }
    }

    /// The index for an answer, up to date unless the config forbids that.
    pub(crate) fn open(&self, config: &Config, need: &Need, call: &Call) -> Refusable<Open> {
        self.open_with(config, need, None, call)
    }

    /// As [`Self::open`], for a question that needs only some files as long as
    /// there is no index of all. If a run for all is going on, it waits for that.
    pub(crate) fn open_part(
        &self,
        config: &Config,
        need: &Need,
        choose: Choose,
        call: &Call,
    ) -> Refusable<Open> {
        // Such an index has no churn.
        self.open_with(config, need, (!need.churn).then_some(choose), call)
    }

    /// As [`Self::open`], for a question that only follows imports. Without an index
    /// of the whole project it reads just these, as the command does.
    ///
    /// Nothing of that is left for the next call. So if it takes too long, a run
    /// for the whole index begins, which goes on after this call.
    pub(crate) fn open_imports(
        &self,
        config: &Config,
        need: &Need,
        call: &Call,
    ) -> Refusable<Open> {
        let failed = |problem| failure_of(&problem);
        if config.auto_index && !has_whole_index(config).map_err(failed)? {
            let is_over = || call.stop.is_set() || Instant::now() >= call.deadline;
            let opened = open_only_imports(config, &is_over).map_err(failed)?;
            if let Some(Opened { mut db, freshness: Some(mut freshness) }) = opened {
                let broken = |error: rusqlite::Error| failure_of(&error.into());
                call.stop.ends_queries_of(&mut db).map_err(broken)?;
                self.watch.describe(&mut freshness, config.auto_index);
                let files = KnownFiles::default();
                return Ok(Open { db, freshness, has_news: true, files });
            }
            if call.stop.is_set() {
                return Err(Failure::cancelled());
            }
        }
        self.open(config, need, call)
    }

    fn open_with(
        &self,
        config: &Config,
        need: &Need,
        choose: Option<Choose>,
        call: &Call,
    ) -> Refusable<Open> {
        *self.last_question.lock().unwrap_or_else(PoisonError::into_inner) = Some(Instant::now());
        let mut auto_indexed = None;
        let mut need = *need;
        let mut part: Option<Part> = None;
        loop {
            if let Some(newer) = newer_version(config) {
                return Err(newer);
            }
            let (mut commit, mut files) = (None, KnownFiles::default());
            let opened = if config.auto_index && !need.no_update {
                self.run.wait_for_what_it_saw(call);
                let current = open_if_current(config, &need, &self.memory)
                    .map_err(|problem| why_unreadable(config, need, &problem))?;
                current.map(|current| {
                    (commit, files) = (Some(current.commit), current.files);
                    Opened { db: current.db, freshness: None }
                })
            } else {
                // A run of this call has stored what was chosen for it.
                let chosen = || Ok(part.clone());
                let choose = if part.is_some() { Some(&chosen as Choose) } else { choose };
                let opened = match choose {
                    Some(choose) => open_part(config, &need, choose, &mut |_| {}),
                    None => open_current(config, &need, &mut |_| {}),
                };
                Some(opened.map_err(|problem| failure_of(&problem))?)
            };
            if let Some(Opened { mut db, freshness }) = opened {
                let broken = |error: rusqlite::Error| failure_of(&error.into());
                call.stop.ends_queries_of(&mut db).map_err(broken)?;
                let has_news = freshness.is_some() || auto_indexed.is_some();
                let freshness = match freshness {
                    Some(freshness) => freshness,
                    None => match commit {
                        Some(commit) => Freshness::read_at(&db, commit),
                        None => Freshness::read(&db, config),
                    }
                    .map_err(broken)?,
                };
                let mut freshness = Freshness { auto_indexed, ..freshness };
                self.watch.describe(&mut freshness, config.auto_index);
                return Ok(Open { db, freshness, has_news, files });
            }
            let started = Instant::now();
            if part.is_none()
                && let Some(choose) = choose
                && !has_whole_index(config).map_err(|problem| failure_of(&problem))?
            {
                part = choose().map_err(|refusal| failure_of(&refusal.into()))?;
            }
            let hands_over = part.is_none();
            let work = Work { command: &[INDEX], config, part: part.as_ref(), hands_over };
            let Done { said, is_enough } = self.run.run(work, call, || not_yet(config))?;
            // Another run may have read a file before its last edit, or work with
            // other settings, or have failed because of them.
            need.no_update = is_enough;
            let said = match said {
                Err(reason) if is_enough => return Err(Failure::new(500, reason)),
                said => said.unwrap_or_default(),
            };
            auto_indexed = read_report(&said)
                .map(|run| AutoIndexed { elapsed_ms: millis(started.elapsed()), ..run });
        }
    }

    /// The index as it is, for what doesn't depend on the files. Makes one only
    /// if there is none that can be read.
    pub(crate) fn open_any(&self, config: &Config, reader: &str, call: &Call) -> Refusable<Open> {
        if let Some(newer) = newer_version(config) {
            return Err(newer);
        }
        let need = Need { reader, churn: false, no_update: true };
        match open_current(config, &need, &mut |_| {}) {
            Ok(Opened { db, freshness }) => {
                let freshness = freshness.map_or_else(|| Freshness::read(&db, config), Ok);
                let mut freshness = freshness.map_err(|error| failure_of(&error.into()))?;
                self.watch.describe(&mut freshness, false);
                Ok(Open { db, freshness, has_news: false, files: KnownFiles::default() })
            }
            Err(Problem::Refusal(_)) if config.auto_index => {
                self.open(config, &Need { no_update: false, ..need }, call)
            }
            Err(problem) => Err(failure_of(&problem)),
        }
    }

    /// What a watcher does after a change. While somebody asks, it looks by itself, so
    /// that the next question only compares times, and a question that comes meanwhile
    /// doesn't look once more. Otherwise it leaves that to the run: people edit for
    /// hours beside a server that they don't use.
    pub(crate) fn follow_files(&self, config: &Config) -> Refusable<Option<AutoIndexed>> {
        if self.is_in_use() && self.is_current(config) {
            return Ok(None);
        }
        let done = self.update(config)?;
        if self.is_in_use() {
            self.is_current(config);
        }
        Ok(done)
    }

    fn is_in_use(&self) -> bool {
        const IN_USE: Duration = Duration::from_mins(10);
        let last = *self.last_question.lock().unwrap_or_else(PoisonError::into_inner);
        last.is_some_and(|last| last.elapsed() < IN_USE)
    }

    /// Whether there is nothing to do. The next question remembers what this saw.
    fn is_current(&self, config: &Config) -> bool {
        self.run.wait_for_rest();
        let need = Need { reader: "codemap", churn: true, no_update: false };
        // If it fails, the run or the next question says why.
        config.auto_index
            && open_if_current(config, &need, &self.memory).is_ok_and(|current| current.is_some())
    }

    /// Brings the index up to date, also if questions don't. Gives what the run
    /// did, if there was anything to do.
    pub(crate) fn update(&self, config: &Config) -> Refusable<Option<AutoIndexed>> {
        if let Some(newer) = newer_version(config) {
            return Err(newer);
        }
        if !config.auto_index && !has_index(&config.database) {
            return Ok(None);
        }
        let config = &with_auto_index(config);
        let hands_over = self.is_in_use();
        let work = Work { command: &[INDEX], config, part: None, hands_over };
        loop {
            let Done { said, is_enough } =
                self.run.run(work, &Call::without_end(config), String::new)?;
            // Another run may have begun before the change.
            if is_enough {
                return said
                    .map(|report| read_report(&report))
                    .map_err(|reason| Failure::new(500, reason));
            }
        }
    }

    /// Makes the index of another commit, unless it is there. If that is not
    /// possible, whoever opens it gets the reason.
    pub(crate) fn prepare_base(&self, base: &Base, call: &Call) -> Refusable<()> {
        let command = &[BASE_INDEX, base.commit];
        let work = Work { command, config: base.config, part: None, hands_over: false };
        let not_yet = || {
            "The index of the base commit is being built. Repeat the same call in a few seconds."
                .to_owned()
        };
        while !base.is_there() {
            let Done { is_enough, .. } = self.base_run.run(work, call, not_yet)?;
            if is_enough {
                break;
            }
        }
        Ok(())
    }

    /// Ends the runs that are going on, for good.
    pub(crate) fn stop(&self, state_dir: &Path) {
        if let Some(run) = self.run.stop() {
            Running::forget(state_dir, run);
        }
        self.base_run.stop();
    }
}

/// The settings for a run that nobody has asked for. They stay the same if they allow it
/// already: a question knows by them that the run is enough for it.
fn with_auto_index(config: &Config) -> Config {
    let mut config = config.clone();
    if !config.auto_index {
        config.user = config.user.with_auto_index();
    }
    config
}

/// A run says on stdout what it did, or nothing if there was nothing to do.
fn read_report(report: &str) -> Option<AutoIndexed> {
    let report: Value = serde_json::from_str(report).ok()?;
    let mode = serde_json::from_value(report["mode"].clone()).ok()?;
    let files = usize::try_from(report["files"].as_u64()?).ok()?;
    Some(AutoIndexed { mode, files, elapsed_ms: report["elapsed_ms"].as_u64()? })
}

fn failure_of(problem: &Problem) -> Failure {
    let status = if matches!(problem, Problem::Refusal(_)) { 400 } else { 500 };
    Failure::new(status, problem.to_string())
}

/// An index that is taken as it is says why nobody can read it, and what helps.
fn why_unreadable(config: &Config, need: Need, problem: &Problem) -> Failure {
    match open_current(config, &Need { no_update: true, ..need }, &mut |_| {}) {
        Err(Problem::Refusal(Refusal(reason))) => Failure::new(500, reason),
        _ => failure_of(problem),
    }
}

fn not_yet(config: &Config) -> String {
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
        let db = codemap_db::open_existing(&config.database)?;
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

#[cfg(test)]
mod tests {
    use std::{fs, process};

    use codemap_project::config::{Overrides, UserConfig};
    use tempfile::tempdir;

    use super::*;

    fn config(folder: &Path, user: UserConfig) -> Config {
        Config::resolve(folder, folder, user, &Overrides::default(), &mut |_| {}).unwrap()
    }

    /// Otherwise a question that joins a run of the watcher looks once more.
    #[test]
    fn a_run_of_the_watcher_has_the_settings_of_a_question() {
        let folder = tempdir().unwrap();
        let settings = |auto_index: Value| {
            let user = serde_json::from_value(serde_json::json!({ "autoIndex": auto_index }));
            let config = config(folder.path(), user.unwrap());
            (format!("{:?}", config.user), format!("{:?}", with_auto_index(&config).user))
        };
        for allowed in [Value::Null, Value::Bool(true)] {
            let (of_question, of_watcher) = settings(allowed);
            assert_eq!(of_question, of_watcher);
        }
        let (of_question, of_watcher) = settings(Value::Bool(false));
        assert_ne!(of_question, of_watcher);
    }

    #[test]
    fn a_call_that_waited_too_long_hears_how_far_the_index_is() {
        let folder = tempdir().unwrap();
        let config = config(folder.path(), UserConfig::default());
        assert_eq!(
            not_yet(&config),
            "The index is being built. Repeat the same call in a few seconds."
        );
        let id = process::id();
        let lock = format!(
            r#"{{"pid":{id},"started_at":"2999-01-01T00:00:00.000Z","files":{{"done":250,"total":900}}}}"#
        );
        fs::write(folder.path().join("index.lock"), lock).unwrap();
        let text = not_yet(&config);
        assert!(text.starts_with("The index is being built: 250 of 900 files after "), "{text}");
    }
}
