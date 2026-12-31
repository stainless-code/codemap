//! Opens the index for an answer, and brings it up to date first.

use std::path::Path;
use std::time::{Duration, Instant};

use codemap_db::rusqlite::{self, Connection};
use codemap_project::{Config, Refusal, find_files};

use crate::coverage::{self, IndexCoverage};
use crate::database::{can_replace, check_database, check_link, with_repair};
use crate::draft::Draft;
use crate::freshness::{AutoIndexed, Freshness};
use crate::full::write_new;
use crate::hand_over::{HandOver, Looks};
use crate::imports_only::read_imports_until;
use crate::inspect::{OfGit, State, inspect_with};
use crate::memory::{self, Current, Memory, Moment};
use crate::part::Choose;
use crate::run::{Indexed, Mode, Problem};
use crate::session::Session;
use crate::update::{Plan, write_changes, write_part};
use crate::{Line, on_disk, settings, worktree};

const ABSENT: &str = "There is no index. Run `codemap --full`.";
const OUTDATED: &str = "The index is from an older build. Run `codemap --full`.";
const UNFINISHED: &str =
    "The index is not complete, because its first run did not finish. Run `codemap --full`.";

/// What an answer takes from the index.
#[derive(Clone, Copy, Debug)]
pub struct Need<'a> {
    /// Who asks, as the start of a sentence: `This query`, `impact`.
    pub reader: &'a str,
    /// Whether it reads `file_churn`, or `meta`, which says what that is made of.
    pub churn: bool,
    /// `--no-auto-index`: takes the index as it is.
    pub no_update: bool,
}

/// An index to read from. The connection is in a transaction, so everything it
/// reads comes from one moment, also while another program updates the index.
#[derive(Debug)]
pub struct Opened {
    pub db: Connection,
    /// Nothing if the index was already up to date.
    pub freshness: Option<Freshness>,
}

/// Every command and every server opens the index with this.
///
/// Most of the time the index is up to date, and then nobody has to wait for
/// anybody. Otherwise this waits for the lock and runs an update, unless the
/// config or the caller doesn't want that. Then `freshness` has a warning.
pub fn open_current(
    config: &Config,
    need: &Need,
    report: &mut dyn FnMut(Line),
) -> Result<Opened, Problem> {
    open_with(config, need, None, Looks::for_next_command(), report).map(|(opened, _)| opened)
}

/// Brings the index up to date for the server that has started this program. `tell`
/// gets what the run did as soon as others can read the index. The rest is for the
/// questions after that.
pub fn update_for_server(
    config: &Config,
    need: &Need,
    tell: impl FnOnce(Option<AutoIndexed>),
    report: &mut dyn FnMut(Line),
) -> Result<Option<HandOver>, Problem> {
    let (Opened { db, freshness }, looks) =
        open_with(config, need, None, Looks::for_server(), report)?;
    tell(freshness.and_then(|freshness| freshness.auto_indexed));
    Ok(looks.hand_over(&db, config, need.churn))
}

/// As [`open_current`], for a question that only needs some files. Without a
/// complete index, only those are read, and the answer says so. A complete one is
/// used as it is, and `choose` doesn't run.
pub fn open_part(
    config: &Config,
    need: &Need,
    choose: Choose,
    report: &mut dyn FnMut(Line),
) -> Result<Opened, Problem> {
    // Such an index has no churn.
    let looks = Looks::for_next_command();
    let choose = (!need.churn).then_some(choose);
    open_with(config, need, choose, looks, report).map(|(opened, _)| opened)
}

fn open_with(
    config: &Config,
    need: &Need,
    choose: Option<Choose>,
    mut looks: Looks,
    report: &mut dyn FnMut(Line),
) -> Result<(Opened, Looks), Problem> {
    if need.no_update || !config.auto_index {
        return open_as_it_is(config, need, choose).map(|opened| (opened, looks));
    }
    if looks.are_for_next_command() {
        looks.earlier = on_disk::load(config);
        if let Some(db) = looks.earlier.as_ref().and_then(|earlier| earlier.recall(config, need)) {
            return Ok((Opened { db, freshness: None }, looks));
        }
    }
    let seen = match Seen::now(config, need, &mut looks) {
        // The run that follows replaces it.
        Err(error) if can_replace(config, &error) => None,
        Err(error) => {
            check_database(config)?;
            return Err(error.into());
        }
        Ok(seen) => seen,
    };
    if let Some(Seen { state: State::Current { .. }, db, .. }) = seen {
        if looks.are_for_next_command() {
            looks.keep(&db, config, need.churn);
            looks = Looks::default();
        }
        return Ok((Opened { db, freshness: None }, looks));
    }

    let started = Instant::now();
    let indexed = update(config, need, seen, choose, &mut looks, report)?;
    if looks.are_for_next_command() && matches!(indexed, Some((Mode::Full, _))) {
        look_for_next_command(config);
    }
    let db = open(&config.database)?;
    let freshness = match indexed {
        None => None,
        Some((mode, files)) => {
            let elapsed_ms = started.elapsed().as_millis().try_into().unwrap_or(u64::MAX);
            let auto_indexed = Some(AutoIndexed { mode, files, elapsed_ms });
            Some(Freshness { auto_indexed, ..Freshness::read(&db, config)? })
        }
    };
    Ok((Opened { db, freshness }, looks))
}

/// After a new index. Beside that, one more look takes no time.
pub(crate) fn look_for_next_command(config: &Config) {
    let need = Need { reader: "codemap", churn: true, no_update: false };
    let mut looks = Looks::for_next_command();
    if looks.are_for_next_command()
        && let Ok(Some(Seen { state: State::Current { .. }, db, .. })) =
            Seen::now(config, &need, &mut looks)
    {
        looks.keep(&db, config, need.churn);
    }
}

/// As [`open_current`], for a question that only follows imports. Without a
/// complete index it doesn't wait for one: it reads just these rows of all files,
/// into memory.
pub fn open_imports(
    config: &Config,
    need: &Need,
    report: &mut dyn FnMut(Line),
) -> Result<Opened, Problem> {
    if need.no_update || !config.auto_index || has_all(config)? {
        return open_current(config, need, report);
    }
    match open_only_imports(config, &|| false)? {
        Some(opened) => Ok(opened),
        None => open_current(config, need, report),
    }
}

/// The part of [`open_imports`] without a complete index.
///
/// Nothing if `is_over` says so on the way, for a server, whose clients come and go.
/// And nothing for a project with names that nobody imports: only their uses tell
/// who takes them.
pub fn open_only_imports(
    config: &Config,
    is_over: &dyn Fn() -> bool,
) -> Result<Option<Opened>, Problem> {
    let started = Instant::now();
    let paths = find_files(config)?.paths;
    if codemap_modules::has_given_names(&paths) {
        return Ok(None);
    }
    let files = paths.len();
    let Some(db) = read_imports_until(config, paths, is_over)? else { return Ok(None) };
    let elapsed_ms = started.elapsed().as_millis().try_into().unwrap_or(u64::MAX);
    let auto_indexed = Some(AutoIndexed { mode: Mode::Imports, files, elapsed_ms });
    let freshness = Freshness::read(&db, config)?;
    // It was read just now, from the files as they are.
    let last_indexed_commit = freshness.head_commit.clone();
    let freshness = Freshness { auto_indexed, last_indexed_commit, warning: None, ..freshness };
    Ok(Some(Opened { db, freshness: Some(freshness) }))
}

/// The index if it is up to date. This waits
/// for nobody and changes nothing, for a server, whose runs are programs of their
/// own. `memory` is that of the server.
pub fn open_if_current(
    config: &Config,
    need: &Need,
    memory: &Memory,
) -> Result<Option<Current>, Problem> {
    let look = |earlier: Option<&Moment>| {
        let seen = match Seen::look(config, |db, config| {
            let (state, tree) = inspect_with(db, config, need.churn, None, earlier)?;
            Ok((state, OfGit::from(tree.as_ref())))
        }) {
            Err(error) if can_replace(config, &error) => None,
            seen => seen?,
        };
        Ok(seen.and_then(|Seen { state, db, git }| match state {
            State::Current { commit } => Some(memory::Seen { db, commit, git }),
            State::Behind(_) | State::Unusable => None,
        }))
    };
    memory.recall_or(config, need, look)
}

/// Whether there is an index of the whole project, also one that is out of date.
pub fn has_whole_index(config: &Config) -> Result<bool, Problem> {
    Ok(has_all(config)?)
}

/// Whether there is an index at all, also one that is out of date.
pub fn has_index(database: &Path) -> bool {
    let look = || codemap_db::open_read_only(database)?.table_exists(None, "files");
    // What can't be read has a reason, which whoever opens it gets.
    database.exists() && look().unwrap_or(true)
}

/// How many files the index has, whatever its state. 0 without one.
pub fn count_files(database: &Path) -> usize {
    let count = |db: Connection| -> rusqlite::Result<i64> {
        db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))
    };
    let count = codemap_db::open_read_only(database).and_then(count).unwrap_or(0);
    usize::try_from(count).unwrap_or(0)
}

/// A look without a lock, and the index as it was then.
struct Seen {
    state: State,
    db: Connection,
    git: OfGit,
}

impl Seen {
    /// Nothing without a complete index.
    fn now(config: &Config, need: &Need, looks: &mut Looks) -> rusqlite::Result<Option<Self>> {
        Self::look(config, |db, config| looks.inspect(db, config, need.churn))
    }

    fn look(
        config: &Config,
        inspect: impl FnOnce(&Connection, &Config) -> rusqlite::Result<(State, OfGit)>,
    ) -> rusqlite::Result<Option<Self>> {
        if !config.database.exists() {
            return Ok(None);
        }
        let db = open(&config.database)?;
        if !is_complete(&db)? {
            return Ok(None);
        }
        let (state, git) = inspect(&db, &settings::with_stored(&db, config))?;
        Ok(Some(Self { state, db, git }))
    }

    /// Every run leaves its time in `meta`.
    fn is_still_true(&self, db: &Connection) -> rusqlite::Result<bool> {
        let read = |db: &Connection| -> rusqlite::Result<Vec<(String, String)>> {
            db.prepare("SELECT key, value FROM meta ORDER BY key")?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect()
        };
        Ok(read(&self.db)? == read(db)?)
    }
}

/// Nothing if another run has done it in the meantime.
fn update(
    config: &Config,
    need: &Need,
    seen: Option<Seen>,
    choose: Option<Choose>,
    looks: &mut Looks,
    report: &mut dyn FnMut(Line),
) -> Result<Option<(Mode, usize)>, Problem> {
    let mut session = Session::wait(config, report)?;
    let mut seen = seen;
    with_repair(config, &mut session, |session| {
        update_once(config, need, seen.take(), choose, looks, session)
    })
}

fn update_once(
    config: &Config,
    need: &Need,
    seen: Option<Seen>,
    choose: Option<Choose>,
    looks: &mut Looks,
    session: &mut Session,
) -> Result<Option<(Mode, usize)>, Problem> {
    let mut has_all = has_all(config)?;
    let copy = if has_all { None } else { worktree::start(config, session) };
    has_all |= copy.is_some();
    if has_all {
        let config = copy.as_ref().map_or(config, Draft::config);
        let db = codemap_db::open(&config.database)?;
        db.busy_timeout(Duration::from_secs(1))?;
        let config = settings::with_stored(&db, config);
        let state = match seen {
            Some(seen) if !session.has_waited() && seen.is_still_true(&db)? => seen.state,
            _ => looks.inspect(&db, &config, need.churn)?.0,
        };
        let done = match state {
            State::Unusable => None,
            State::Current { .. } => {
                drop(db);
                Some(None)
            }
            State::Behind(snapshot) => {
                let plan = Plan::new(*snapshot, !need.churn);
                let indexed = write_changes(db, &config, plan, session)?;
                Some(Some((indexed.mode, indexed.files)))
            }
        };
        if let Some(done) = done {
            copy.map_or(Ok(()), Draft::finish)?;
            return Ok(done);
        }
    }
    if let Some(choose) = choose.filter(|_| !has_all)
        && let Some(part) = choose()?
        && let Some(Indexed { mode, files, .. }) = write_part(config, &part, session)?
    {
        return Ok(Some((mode, files)));
    }
    let Indexed { mode, files, .. } = write_new(config, &[], session)?;
    Ok(Some((mode, files)))
}

/// Whether the index holds the whole project, as it was at some time.
pub(crate) fn has_all(config: &Config) -> rusqlite::Result<bool> {
    if !config.database.exists() {
        return Ok(false);
    }
    match codemap_db::open_read_only(&config.database).and_then(|db| is_complete(&db)) {
        Err(error) if can_replace(config, &error) => Ok(false),
        has_all => has_all,
    }
}

fn is_complete(db: &Connection) -> rusqlite::Result<bool> {
    Ok(coverage::state(db)?.is_some_and(|state| state == "full"))
}

fn open_as_it_is(config: &Config, need: &Need, choose: Option<Choose>) -> Result<Opened, Problem> {
    let refuse = |reason: &str| Err(Refusal(reason.to_owned()).into());
    let unreadable = |error: rusqlite::Error| {
        Refusal(format!(
            "{} could not read the index ({}): {}. A locked or damaged index cannot answer a whole-index read — retry once it is free, or rebuild it with `codemap --full`.",
            need.reader,
            config.database.display(),
            codemap_db::words_of(&error)
        ))
    };
    check_link(config)?;
    if !config.database.exists() {
        return refuse(ABSENT);
    }
    let look = || -> rusqlite::Result<_> {
        let db = open(&config.database)?;
        let coverage = IndexCoverage::read(&db)?;
        let problem = if codemap_db::is_outdated(&db)? {
            Some(OUTDATED)
        } else if coverage::state(&db)?.is_some() {
            None
        } else if db.table_exists(None, "files")? {
            Some(UNFINISHED)
        } else {
            Some(ABSENT)
        };
        Ok((db, coverage, problem))
    };
    let (db, coverage, problem) = look().map_err(unreadable)?;
    if let Some(problem) = problem {
        return refuse(problem);
    }
    if coverage.is_partial() {
        let part = choose.map_or(Ok(None), |choose| choose())?;
        let compare_with = (!need.no_update).then_some(config);
        let missing = part
            .map(|part| coverage::missing(&db, &part.files, compare_with))
            .transpose()
            .map_err(unreadable)?;
        if missing.as_ref().is_none_or(|missing| !missing.is_empty()) {
            let missing = missing.unwrap_or_default();
            return refuse(&refuse_partial(&coverage, &missing, config, need));
        }
    }
    let freshness = if need.no_update || coverage.is_partial() {
        Freshness::read(&db, config)
    } else {
        Freshness::check(&db, config, need.churn, "answers")
    };
    Ok(Opened { freshness: Some(freshness.map_err(unreadable)?), db })
}

fn refuse_partial(
    coverage: &IndexCoverage,
    missing: &[String],
    config: &Config,
    need: &Need,
) -> String {
    let IndexCoverage { indexed_files, include_set_files, .. } = coverage;
    let missing = if missing.is_empty() {
        String::new()
    } else {
        format!(" and does not cover this run's files ({})", missing.join(", "))
    };
    let scope = coverage.scope();
    let share = format!("{indexed_files} of {include_set_files} files{scope}{missing}");
    let reader = need.reader;
    if need.no_update {
        let way_out = if config.auto_index {
            "or drop `--no-auto-index`"
        } else {
            "or turn on `autoIndex` in your codemap config"
        };
        return format!(
            "The index is partial — {share} — and automatic indexing is off, so this run would answer from incomplete data. Run `codemap --full` for a complete index, {way_out}."
        );
    }
    format!(
        "{reader} reads the whole index, but the index is partial — {share} — so the answer would be incomplete. Run `codemap --full` for a complete index, or turn on `autoIndex` in your codemap config."
    )
}

/// In a transaction that has already begun to read.
pub(crate) fn open(database: &Path) -> rusqlite::Result<Connection> {
    let db = codemap_db::open_read_only(database)?;
    db.execute_batch("PRAGMA query_only = 1; BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1;")?;
    Ok(db)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use codemap_project::config::Overrides;
    use tempfile::TempDir;

    use super::*;

    /// A project whose index has a schema and this `meta`.
    fn project(meta: &[(&str, &str)]) -> (TempDir, Config) {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path();
        let config = Config::load(root, root, None, &Overrides::default(), &mut |_| ()).unwrap();
        let db = codemap_db::open(&config.database).unwrap();
        codemap_db::create_tables(&db).unwrap();
        for (key, value) in meta {
            codemap_db::set_meta(&db, key, value).unwrap();
        }
        (folder, config)
    }

    fn refusal(config: &Config) -> String {
        let need = Need { reader: "A test", churn: false, no_update: true };
        open_current(config, &need, &mut |_| ()).unwrap_err().to_string()
    }

    #[test]
    fn says_why_an_index_cannot_answer() {
        let (_folder, config) = project(&[]);
        assert_eq!(refusal(&config), UNFINISHED);

        let (_folder, config) = project(&[("index_coverage", "full"), ("schema_version", "1")]);
        assert_eq!(refusal(&config), OUTDATED);

        let text = "This is no index, but long enough to be read as one.".repeat(99);
        fs::write(&config.database, text).unwrap();
        let text = refusal(&config);
        assert!(text.starts_with("A test could not read the index ("), "{text}");
        assert!(text.contains("): file is not a database. A locked or damaged"), "{text}");

        fs::remove_file(&config.database).unwrap();
        assert_eq!(refusal(&config), ABSENT);
    }

    #[test]
    fn a_locked_index_says_so() {
        let (_folder, config) = project(&[("index_coverage", "full")]);
        let other = Connection::open(&config.database).unwrap();
        other
            .execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; DELETE FROM meta;")
            .unwrap();
        let text = refusal(&config);
        assert!(text.contains("SQLite database is locked (SQLITE_BUSY)."), "{text}");
    }

    #[test]
    fn a_part_of_the_project_does_not_answer_for_all() {
        let (_folder, config) = project(&[
            ("index_coverage", "partial"),
            ("index_coverage_files", r#"["a.ts"]"#),
            ("index_coverage_anchors", r#"["w","x","y","z"]"#),
            ("index_coverage_include_set", "7"),
        ]);
        let text = refusal(&config);
        assert!(text.contains("partial — 1 of 7 files (scoped to w, x, y, z) —"), "{text}");
    }
}
