//! `--ephemeral`: an index for one answer, which leaves nothing in the project.

use std::io;

use codemap_db::rusqlite::Connection;
use codemap_index::{Freshness, Need, Opened, is_alive, open_current, open_part};
use codemap_part::Question;
use codemap_project::{Config, Refusal};
use tempfile::TempDir;

use crate::open::{note_line, part_for};
use crate::output::note;

/// The number of the program follows.
const PREFIX: &str = "codemap-ephemeral-";

/// The place of the index. It has to outlive the connection.
pub(super) struct Folder(TempDir);

impl Folder {
    pub(super) fn new() -> io::Result<Self> {
        remove_left_behind();
        let prefix = format!("{PREFIX}{}-", std::process::id());
        tempfile::Builder::new().prefix(&prefix).tempdir().map(Self)
    }

    pub(super) fn index(
        &self,
        config: &Config,
        need: &Need,
        question: &Question,
    ) -> Result<Connection, Refusal> {
        let config = Config {
            state_dir: self.0.path().to_owned(),
            database: self.0.path().join("index.db"),
            auto_index: true,
            ..config.clone()
        };
        // Only a whole index has churn.
        let part = if need.churn { None } else { part_for(&config, question)? };
        let opened = if let Some(part) = part {
            open_part(&config, need, &|| Ok(Some(part.clone())), &mut note_line)
        } else {
            note("Ephemeral: this query needs the full index; indexing the whole project.");
            open_current(&config, need, &mut note_line)
        };
        let Opened { db, freshness } = opened.map_err(|problem| Refusal(problem.to_string()))?;
        if let Some(mut freshness) = freshness {
            if let Some(indexed) = freshness.auto_indexed.take() {
                note(format!(
                    "Ephemeral: indexed {} file(s) in {}ms in a temporary folder; nothing written to the state dir.",
                    indexed.files, indexed.elapsed_ms
                ));
            }
            Freshness::notes(&freshness).iter().for_each(note);
        }
        Ok(db)
    }
}

/// An index can have gigabytes, and a program that was killed removes nothing.
fn remove_left_behind() {
    for entry in std::env::temp_dir().read_dir().into_iter().flatten().flatten() {
        let name = entry.file_name();
        let program = name.to_str().and_then(|name| name.strip_prefix(PREFIX)?.split('-').next());
        if program.and_then(|program| program.parse().ok()).is_some_and(|id| !is_alive(id)) {
            // It may belong to someone else, or be gone by now.
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}
