//! A run for a server has looked at the whole project. It hands over what it looked at,
//! so that the server doesn't have to look again. See "A question to a server" in
//! `README.md`.

use std::thread::{self, JoinHandle};

use codemap_db::rusqlite::{self, Connection};
use codemap_disk::{Notes, noting};
use codemap_project::{Config, GitTree, look_at_folders};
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
    then: Then,
}

/// What a look has found.
#[derive(Debug)]
enum Then {
    /// Nothing to do, for this commit
    Current(String),
    /// Something to do. Another thread opens all folders once more meanwhile.
    Behind { tree: GitTree, folders: JoinHandle<Notes> },
    /// It needs a new index, or Git hasn't said enough.
    Unknown,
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
        let then = match (&state, tree) {
            (State::Current { commit }, _) => Then::Current(commit.clone()),
            (State::Behind(_), Some(tree)) if tree.closed.is_some() => {
                let (config, closed) = (config.clone(), tree.closed.clone().unwrap_or_default());
                let look = move || noting(|| look_at_folders(&config, &closed)).1;
                Then::Behind { tree, folders: thread::spawn(look) }
            }
            _ => Then::Unknown,
        };
        self.last = Some(Noted { before, notes, then });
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
        let Noted { before, mut notes, then } = self.last?;
        let commit = match then {
            Then::Current(commit) => commit,
            Then::Behind { tree, folders } => {
                let config = settings::with_stored(db, config);
                let (seen, later) = noting(|| inspect_with(db, &config, needs_churn, Some(tree)));
                let (State::Current { commit }, _) = seen.ok()? else { return None };
                notes.add(later);
                notes.add(folders.join().ok()?);
                commit
            }
            Then::Unknown => return None,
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

    /// Another program may have written it since the run.
    #[test]
    fn an_index_that_is_behind_is_not_handed_over() {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let git = |args: &[&str]| {
            let user = ["-c", "user.name=a", "-c", "user.email=a@b"];
            let done = codemap_project::program::command("git")
                .current_dir(&root)
                .args(user)
                .args(args)
                .output();
            assert!(done.unwrap().status.success(), "{args:?}");
        };
        std::fs::write(root.join("a.ts"), "export const a = 1;\n").unwrap();
        git(&["init", "-q"]);
        git(&["add", "-A"]);
        git(&["commit", "-qm", "one"]);
        let state_dir = root.join(".codemap");
        codemap_project::state::prepare_in(&root, &state_dir).unwrap();
        let user = codemap_project::config::UserConfig::default();
        let overrides = codemap_project::config::Overrides::default();
        let config = Config::resolve(&root, &state_dir, user, &overrides, &mut |_| {}).unwrap();
        crate::run_full(&config, false, &mut |_| {}).unwrap();

        let hand_over = || {
            let db = crate::open::open(&config.database).unwrap();
            let mut looks = Looks { are_noted: true, last: None };
            let state = looks.inspect(&db, &settings::with_stored(&db, &config), true).unwrap();
            (matches!(state, State::Current { .. }), looks.hand_over(&db, &config, true).is_some())
        };
        assert_eq!(hand_over(), (true, true));
        std::fs::write(root.join("a.ts"), "export const other = 1;\n").unwrap();
        assert_eq!(hand_over(), (false, false));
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
