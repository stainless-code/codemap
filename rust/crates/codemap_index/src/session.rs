use codemap_project::Config;

use crate::database::prepare_database;
use crate::phases::Phases;
use crate::run::Problem;
use crate::{Line, Lock};

/// Whether a run may begin with the index of another worktree.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Copying {
    Allowed,
    Done,
    /// The copy was damaged, and the next one would be too.
    GivenUp,
}

/// One run: it knows where it is, and has somebody to talk to.
pub(crate) struct Session<'a> {
    /// Nothing for an index that only this run sees.
    lock: Option<Lock>,
    pub(crate) phases: Phases,
    /// Only an answer needed this run. Then nobody wants to hear more than
    /// what went wrong.
    pub(crate) is_quiet: bool,
    pub(crate) copying: Copying,
    report: &'a mut dyn FnMut(Line),
}

impl<'a> Session<'a> {
    /// For somebody who asked for a run. It fails if another one is going on.
    pub(crate) fn start(
        config: &Config,
        measures: bool,
        report: &'a mut dyn FnMut(Line),
    ) -> Result<Self, Problem> {
        let lock = Lock::acquire(&config.state_dir, report)?;
        let phases = Phases::start(measures)?;
        let mut session =
            Self { lock: Some(lock), phases, is_quiet: false, copying: Copying::Allowed, report };
        prepare_database(config, &mut session)?;
        Ok(session)
    }

    /// For an answer, which rather waits than fails.
    pub(crate) fn wait(config: &Config, report: &'a mut dyn FnMut(Line)) -> Result<Self, Problem> {
        let lock = Lock::wait(&config.state_dir, report)?;
        let phases = Phases::start(false)?;
        let mut session =
            Self { lock: Some(lock), phases, is_quiet: true, copying: Copying::Allowed, report };
        prepare_database(config, &mut session)?;
        Ok(session)
    }

    /// For an answer from an index in memory, which nobody has to wait for.
    pub(crate) fn alone(report: &'a mut dyn FnMut(Line)) -> Self {
        Self {
            lock: None,
            phases: Phases::none(),
            is_quiet: true,
            copying: Copying::Allowed,
            report,
        }
    }

    pub(crate) const fn may_write_files(&self) -> bool {
        self.lock.is_some()
    }

    /// Whether time passed until this run had the lock. The files may have changed.
    pub(crate) fn has_waited(&self) -> bool {
        self.lock.as_ref().is_some_and(|lock| lock.has_waited)
    }

    /// For others who wait for the lock.
    pub(crate) fn report_progress(&mut self, done: usize, total: usize) {
        if let Some(lock) = &mut self.lock {
            lock.report_progress(done, total);
        }
    }

    pub(crate) fn say(&mut self, line: Line) {
        if !self.is_quiet || matches!(line, Line::Note(_)) {
            (self.report)(line);
        }
    }

    pub(crate) fn result(&mut self, line: impl Into<String>) {
        self.say(Line::Result(line.into()));
    }

    pub(crate) fn note(&mut self, line: impl Into<String>) {
        self.say(Line::Note(line.into()));
    }

    pub(crate) fn detail(&mut self, line: impl Into<String>) {
        self.say(Line::Detail(line.into()));
    }

    /// What each part has cost, if somebody wanted to know.
    pub(crate) fn report_phases(&mut self) {
        let phases = std::mem::replace(&mut self.phases, Phases::none());
        phases.finish(&mut |line| self.say(line));
    }
}
