//! `--until-empty`: applies a recipe again and again, until it finds nothing.

use codemap_text::{js, locale_compare};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::answer::{Answer, ChangedFile, Mode, StoppedBy};
use crate::recipe::{Pass, Request, run_pass};
use crate::{Place, Problem};

/// `open` gives an index that knows the files which the last pass changed. The
/// first time there are none.
pub fn apply_until_empty(
    request: &Request,
    max_passes: u32,
    open: &mut dyn FnMut(&[String]) -> Result<Connection, Problem>,
) -> Result<Answer, Problem> {
    let mut run = Run { request, changed: Vec::new(), skipped: Vec::new() };
    let mut changed: Vec<String> = Vec::new();
    let mut last = Answer::empty(request.mode);
    for pass in 1..=max_passes {
        let db = open(&changed)?;
        let preview = run.pass(&db, Mode::DryRun)?;
        let stopped = if !preview.conflicts.is_empty() {
            StoppedBy::Conflicts
        } else if preview.summary.rows == 0 {
            StoppedBy::Empty
        } else if request.mode == Mode::DryRun {
            StoppedBy::Complete
        } else {
            last = run.pass(&db, Mode::Apply)?;
            if last.conflicts.is_empty() {
                changed = last.files.iter().map(|file| file.file_path.clone()).collect();
                run.add(&last.files);
                continue;
            }
            return Ok(run.finish(last, pass, StoppedBy::Conflicts));
        };
        return Ok(run.finish(preview, pass, stopped));
    }
    Ok(run.finish(last, max_passes, StoppedBy::Cap))
}

struct Run<'a> {
    request: &'a Request<'a>,
    /// By all passes.
    changed: Vec<ChangedFile>,
    skipped: Vec<Place>,
}

impl Run<'_> {
    fn pass(&mut self, db: &Connection, mode: Mode) -> Result<Answer, Problem> {
        let written: FxHashSet<String> =
            self.changed.iter().map(|file| file.file_path.clone()).collect();
        let answer = run_pass(db, self.request, &Pass { mode, written: &written });
        let answer = answer.map_err(|problem| match problem {
            Problem::Refused(reason) if !self.changed.is_empty() => {
                let files: Vec<_> = self.changed.iter().map(|file| &*file.file_path).collect();
                let end = if self.request.commits { " and are not committed" } else { "" };
                Problem::Refused(format!(
                    "{reason} Earlier passes of this run already wrote {}{end}.",
                    files.join(", ")
                ))
            }
            problem => problem,
        })?;
        for place in &answer.skipped_uses {
            if !self.skipped.contains(place) {
                self.skipped.push(place.clone());
            }
        }
        Ok(answer)
    }

    fn add(&mut self, files: &[ChangedFile]) {
        for file in files {
            match self.changed.iter_mut().find(|known| known.file_path == file.file_path) {
                Some(known) => known.rows_applied += file.rows_applied,
                None => self.changed.push(file.clone()),
            }
        }
    }

    fn finish(mut self, mut answer: Answer, passes: u32, stopped: StoppedBy) -> Answer {
        self.skipped.sort_by(|a, b| {
            locale_compare(&a.file_path, &b.file_path)
                .then_with(|| js::compare(&a.file_path, &b.file_path))
                .then(a.line_start.cmp(&b.line_start))
        });
        answer.skipped_uses = self.skipped;
        answer.passes = Some(passes);
        answer.terminated_by = Some(stopped);
        answer.mode = self.request.mode;
        if !self.changed.is_empty() {
            answer.applied = true;
            answer.summary.files = self.changed.len();
            answer.summary.files_modified = self.changed.len();
            let rows = self.changed.iter().map(|file| file.rows_applied).sum();
            // The rows of the last pass are among them, unless it stopped the loop.
            let left = if stopped == StoppedBy::Cap { 0 } else { answer.summary.rows };
            answer.summary.rows = rows + left;
            answer.summary.rows_applied = rows;
            answer.files = self.changed;
        }
        answer
    }
}
