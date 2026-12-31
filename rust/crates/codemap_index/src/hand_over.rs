//! A run for a server has looked at the whole project. It hands over what it looked at,
//! so that the server doesn't have to look again. See "A question to a server" in
//! `README.md`.

use std::thread::{self, JoinHandle};

use codemap_db::rusqlite::{self, Connection};
use codemap_disk::{Notes, noting};
use codemap_project::{Config, GitTree, look_at_folders};
use serde::{Deserialize, Serialize};

use crate::inspect::{State, closed_in, inspect_with};
use crate::memory::{Before, Index, Moment, UpToDate, is_possible_here};
use crate::{on_disk, settings};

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
    purpose: Purpose,
    /// From another run.
    pub(crate) earlier: Option<Moment>,
    last: Option<Noted>,
}

/// Who wants to know what a look depended on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Purpose {
    #[default]
    Nobody,
    /// The one that has started this program
    Server,
    /// Any command after this one
    NextCommand,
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
    /// Nothing to do
    Current { commit: String, closed: Vec<String> },
    /// Something to do. Another thread opens all folders once more meanwhile.
    Behind { tree: GitTree, folders: JoinHandle<Notes> },
    /// It needs a new index, Git hasn't said enough, or nobody wants to know.
    Unknown,
}

impl Looks {
    pub(crate) fn for_server() -> Self {
        Self::with(Purpose::Server)
    }

    pub(crate) fn for_next_command() -> Self {
        Self::with(Purpose::NextCommand)
    }

    fn with(purpose: Purpose) -> Self {
        let purpose = if is_possible_here() { purpose } else { Purpose::Nobody };
        Self { purpose, ..Self::default() }
    }

    pub(crate) fn are_for_next_command(&self) -> bool {
        self.purpose == Purpose::NextCommand
    }

    /// `config` is the one of [`settings::with_stored`]. Gives also the folders in which
    /// Git lists nothing.
    pub(crate) fn inspect(
        &mut self,
        db: &Connection,
        config: &Config,
        needs_churn: bool,
    ) -> rusqlite::Result<(State, Vec<String>)> {
        let earlier = self.earlier.as_ref();
        let look = || inspect_with(db, config, needs_churn, None, earlier);
        let closed_in = |tree: &Option<GitTree>| closed_in(tree.as_ref()).map(<[_]>::to_vec);
        if self.purpose == Purpose::Nobody {
            let (state, tree) = look()?;
            return Ok((state, closed_in(&tree).unwrap_or_default()));
        }
        let before = Before::now(config);
        let (seen, notes) = noting(look);
        let (state, tree) = seen?;
        let closed = closed_in(&tree);
        let then = match (&state, tree) {
            (State::Current { commit }, _) => {
                Then::Current { commit: commit.clone(), closed: closed.clone().unwrap_or_default() }
            }
            (State::Behind(_), Some(tree))
                if self.purpose == Purpose::Server && tree.closed.is_some() =>
            {
                let (config, closed) = (config.clone(), tree.closed.clone().unwrap_or_default());
                let look = move || noting(|| look_at_folders(&config, &closed, None)).1;
                Then::Behind { tree, folders: thread::spawn(look) }
            }
            _ => Then::Unknown,
        };
        self.last = Some(Noted { before, notes, then });
        Ok((state, closed.unwrap_or_default()))
    }

    /// Writes down what the last look depended on, if it found nothing to do. `db` is
    /// the index that it has seen.
    pub(crate) fn keep(self, db: &Connection, config: &Config, needs_churn: bool) {
        if let Some(Noted { before, notes, then: Then::Current { commit, closed } }) = self.last
            && let Ok(index) = Index::of(db)
        {
            let seen = UpToDate { index, commit, churn: needs_churn, closed };
            if let Some(moment) = before.remember(notes, seen, config) {
                on_disk::save(config, &moment);
            }
        }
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
        let (commit, closed) = match then {
            Then::Current { commit, closed } => (commit, closed),
            Then::Behind { tree, folders } => {
                let config = settings::with_stored(db, config);
                let look = || inspect_with(db, &config, needs_churn, Some(tree), None);
                let (seen, later) = noting(look);
                let (State::Current { commit }, tree) = seen.ok()? else { return None };
                notes.add(later);
                notes.add(folders.join().ok()?);
                (commit, tree?.closed?)
            }
            Then::Unknown => return None,
        };
        let seen = UpToDate { index: Index::of(db).ok()?, commit, churn: needs_churn, closed };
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
            seen: UpToDate { index, commit: String::new(), churn: true, closed: Vec::new() },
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
            let mut looks = Looks { purpose: Purpose::Server, ..Looks::default() };
            let (state, _) =
                looks.inspect(&db, &settings::with_stored(&db, &config), true).unwrap();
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
