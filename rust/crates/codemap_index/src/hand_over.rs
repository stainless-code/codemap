//! A run for a server has looked at the whole project. It hands over what it looked at,
//! so that the server doesn't have to look again. See "A question to a server" in
//! `README.md`.

use codemap_db::rusqlite::{self, Connection};
use codemap_disk::{Notes, noting};
use codemap_project::{Config, GitTree};
use serde::{Deserialize, Serialize};

use crate::inspect::{State, inspect, inspect_with};
use crate::memory::{Before, Index, UpToDate, is_possible_here};
use crate::settings;

/// Another version may look at other places.
const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Written by the run, and read by the server that has started it.
#[derive(Debug, Deserialize, Serialize)]
pub struct HandOver {
    version: String,
    before: Before,
    notes: Notes,
    seen: UpToDate,
}

impl HandOver {
    pub(crate) fn read(text: &str) -> Option<(Before, Notes, UpToDate)> {
        let Self { version, before, notes, seen } = serde_json::from_str(text).ok()?;
        (version == VERSION).then_some((before, notes, seen))
    }
}

/// The looks of one run.
#[derive(Debug, Default)]
pub(crate) struct Looks {
    are_noted: bool,
    last: Option<Noted>,
}

#[derive(Debug)]
struct Noted {
    before: Before,
    notes: Notes,
    tree: Option<GitTree>,
    /// The commit, if there was nothing to do.
    current: Option<String>,
}

impl Looks {
    /// To hand over the last one.
    pub(crate) fn noted() -> Self {
        Self { are_noted: is_possible_here(), last: None }
    }

    /// `config` is the one of [`settings::with_stored`].
    pub(crate) fn inspect(
        &mut self,
        db: &Connection,
        config: &Config,
        needs_churn: bool,
    ) -> rusqlite::Result<State> {
        if !self.are_noted {
            return inspect(db, config, needs_churn);
        }
        let before = Before::now(config);
        let (seen, notes) = noting(|| inspect_with(db, config, needs_churn, None));
        let (state, tree) = seen?;
        let current =
            if let State::Current { commit } = &state { Some(commit.clone()) } else { None };
        self.last = Some(Noted { before, notes, tree, current });
        Ok(state)
    }

    /// `db` is the index after the run.
    ///
    /// The same look runs once more, but Git isn't asked again. If nothing has changed
    /// since the first one, Git would say the same. The server finds out whether that
    /// is so. And if this look finds nothing to do, the one of a question wouldn't
    /// either.
    pub(crate) fn hand_over(
        self,
        db: &Connection,
        config: &Config,
        needs_churn: bool,
    ) -> Option<HandOver> {
        let Noted { before, mut notes, tree, current } = self.last?;
        let commit = if let Some(commit) = current {
            commit
        } else {
            let config = settings::with_stored(db, config);
            let tree = Some(tree?);
            let (seen, later) = noting(|| inspect_with(db, &config, needs_churn, tree));
            let (State::Current { commit }, _) = seen.ok()? else { return None };
            notes.add(later);
            commit
        };
        let seen = UpToDate { index: Index::of(db).ok()?, commit, churn: needs_churn };
        Some(HandOver { version: VERSION.to_owned(), before, notes, seen })
    }
}

#[cfg(test)]
mod tests {
    use codemap_db::rusqlite::Connection;

    use super::*;

    fn handed_over(version: &str) -> String {
        let folder = tempfile::tempdir().unwrap();
        let user = codemap_project::config::UserConfig::default();
        let overrides = codemap_project::config::Overrides::default();
        let config =
            Config::resolve(folder.path(), folder.path(), user, &overrides, &mut |_| {}).unwrap();
        let db = Connection::open_in_memory().unwrap();
        codemap_db::create_tables(&db).unwrap();
        let index = Index::of(&db).unwrap();
        let handed = HandOver {
            version: version.to_owned(),
            before: Before::now(&config),
            notes: Notes::default(),
            seen: UpToDate { index, commit: String::new(), churn: true },
        };
        serde_json::to_string(&handed).unwrap()
    }

    #[test]
    fn only_a_whole_text_of_this_version_counts() {
        let handed = handed_over(VERSION);
        assert!(HandOver::read(&handed).is_some());
        assert!(HandOver::read(&handed_over("0.0.1")).is_none());
        for end in [0, 1, handed.len() / 2, handed.len() - 1] {
            assert!(HandOver::read(&handed[..end]).is_none(), "{end}");
        }
    }
}
