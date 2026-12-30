use std::time::Instant;

use codemap_answers::{AutoIndexed, Index, Unusable};
use codemap_index::{Line, run_full};
use codemap_project::{Config, Refusal};

use crate::output::note;

/// The index for an answer, with a note if it is behind. `reader` names who
/// asks, as in [`Index::open`].
///
/// `may_index`, unless the config forbids it, makes a new index if there is
/// none that can answer.
pub(crate) fn open_index(config: &Config, reader: &str, may_index: bool) -> Result<Index, Refusal> {
    let index = find_index(config, reader, may_index)?;
    index.freshness.notes().iter().for_each(note);
    Ok(index)
}

/// Like [`open_index`], for an answer that says itself what the index misses.
pub(crate) fn find_index(config: &Config, reader: &str, may_index: bool) -> Result<Index, Refusal> {
    match Index::open(config, reader) {
        Err(Unusable::Absent | Unusable::Old | Unusable::Unfinished)
            if may_index && config.auto_index =>
        {
            make(config, reader)
        }
        index => Ok(index?),
    }
}

fn make(config: &Config, reader: &str) -> Result<Index, Refusal> {
    let started = Instant::now();
    run_full(config, false, &mut |line| {
        if let Line::Note(line) = line {
            note(line);
        }
    })
    .map_err(|problem| Refusal(problem.to_string()))?;
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let mut index = Index::open(config, reader)?;
    let files = index.freshness.coverage.indexed_files;
    index.freshness.auto_indexed = Some(AutoIndexed { mode: "full", files, elapsed_ms });
    Ok(index)
}
