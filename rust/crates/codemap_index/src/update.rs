//! Writes only what has changed since the last run.

use std::fs;
use std::time::Instant;

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{FileStore, set_meta};
use codemap_modules::{
    ExportGraph, Fingerprint, ModuleLinks, Modules, Moved, Moves, OtherCommit, Relinked,
    can_type_links_change, write_re_export_chains,
};
use codemap_names::{ChangedNames, Changes as NameChanges, Reach, RustBefore};
use codemap_project::{Config, find_files, git};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::changes::{Changes, find_among};
use crate::churn;
use crate::commit::write_down;
use crate::coverage;
use crate::draft::Draft;
use crate::files::read_files;
use crate::full::{store_facts, write_new};
use crate::inspect::{self, Snapshot, Unusable};
use crate::part::Part;
use crate::phases::Phase;
use crate::projects::Projects;
use crate::read_ahead::ReadAhead;
use crate::report::Stored;
use crate::run::{Indexed, Mode, Problem, REQUESTED};
use crate::session::Session;
use crate::{copies, fingerprint, now, rules, settings};

/// So much is read in a few tenths of a second.
const SMALL_COPY: u64 = 1 << 30;

/// What an update is going to do.
pub(crate) struct Plan {
    pub(crate) snapshot: Snapshot,
    /// Nobody asked for `file_churn`, so new commits can wait.
    skips_churn: bool,
    scope: Scope,
    /// For a commit: where its packages are.
    moved: Vec<Moved>,
}

enum Scope {
    /// All that has changed.
    Project,
    /// The same, for the files of another commit.
    Commit(OtherCommit),
    /// Only the files that somebody named.
    Named {
        /// The index doesn't hold the others either.
        is_index_partial: bool,
    },
    /// What an answer needs, in an index that doesn't hold the others.
    Part {
        files: Vec<String>,
        anchors: Vec<String>,
        /// How many files the project has.
        included: usize,
    },
}

impl Plan {
    pub(crate) fn new(snapshot: Snapshot, skips_churn: bool) -> Self {
        Self { snapshot, skips_churn, scope: Scope::Project, moved: Vec::new() }
    }

    pub(crate) const fn of_commit(
        snapshot: Snapshot,
        moved: Vec<Moved>,
        commit: OtherCommit,
    ) -> Self {
        Self { snapshot, skips_churn: true, scope: Scope::Commit(commit), moved }
    }

    /// Whether every file is as the index knows it, and leads where it did.
    pub(crate) fn is_empty(&self) -> bool {
        let Snapshot { is_moved, changes, .. } = &self.snapshot;
        !is_moved
            && !self.are_packages_installed()
            && changes.count() == 0
            && !changes.import_folders.have_changed()
    }

    fn are_packages_installed(&self) -> bool {
        let Snapshot { stored, fingerprint, .. } = &self.snapshot;
        stored.as_ref().is_some_and(|stored| stored.installed != fingerprint.installed)
    }
}

/// The index follows the project. Whoever calls this holds the lock.
pub(crate) fn write_changes(
    mut db: Connection,
    config: &Config,
    plan: Plan,
    session: &mut Session,
) -> Result<Indexed, Problem> {
    let count = plan.snapshot.changes.count();
    // A copy is never in memory yet, so that pays for a single file too.
    let is_small_copy = matches!(plan.scope, Scope::Commit(_))
        && fs::metadata(&config.database).is_ok_and(|found| found.len() < SMALL_COPY);
    let read_ahead = if is_small_copy { usize::MAX } else { count };
    let _read_ahead = ReadAhead::start(&config.database, read_ahead);
    codemap_db::update(&mut db, count, |db| write(db, config, plan, session))
}

fn write(
    db: &Connection,
    config: &Config,
    plan: Plan,
    session: &mut Session,
) -> Result<Indexed, Problem> {
    let started = Instant::now();
    let has_changed = !plan.is_empty();
    let is_idle = !has_changed && matches!(plan.scope, Scope::Project);
    let are_packages_installed = plan.are_packages_installed();
    let Plan { snapshot, skips_churn, scope, moved } = plan;
    let other_commit = if let Scope::Commit(commit) = &scope { Some(commit) } else { None };
    let is_of_commit = other_commit.is_some();
    let Snapshot { listed_at, commit, inputs, mut fingerprint, stored, is_moved, mut changes } =
        snapshot;

    let projects = Projects::new(config, |language| inputs.manifests_of(language).to_vec());
    let again = projects.files_to_read_again(db, &changes, is_of_commit)?;
    if !again.is_empty() {
        if is_of_commit {
            write_down(&config.root, &again)?;
        }
        changes.changed.extend(again);
        changes.changed.sort_unstable();
    }
    let texts = copies::texts_of(db, config, changes.paths())?;
    let mut names = NameChanges::new(db);
    let rust = RustBefore::read(db, changes.paths().map(String::as_str))?;
    let Replaced { read, added, deleted, files, links } =
        replace_files(db, config, &changes, &projects, &mut names, session)?;
    let modules = Modules::of_commit(&config.root, fingerprint::tsconfig(config), &moved);
    let modules = projects.known_to(modules);
    modules.resolve_imports_of(db, &read)?;
    let mut import_folders = changes.import_folders;
    let moves = Moves {
        read: &read.iter().cloned().collect(),
        added: &added,
        removed: &deleted,
        is_project_moved: is_moved,
        are_packages_installed,
        import_folders: &import_folders,
        other_commit,
    };
    let relinked = relink(db, &modules, &moves, has_changed)?;
    let have_others_moved = moves.have_others_moved();
    if !read.is_empty() || !deleted.is_empty() || have_others_moved || is_of_commit {
        store_facts(db, config)?;
        modules.update_packages(db, &read, &moves)?;
    }
    let edited = Edited {
        have_files_moved: moves.have_files_moved() || !relinked.changed.is_empty(),
        ..compare_links(db, &links)?
    };
    if has_changed || !read.is_empty() || !relinked.changed.is_empty() {
        link(db, &modules, names.reach(&relinked.changed)?, &edited, session)?;
        let rust = (!is_moved).then_some(rust);
        projects.link_rust_again(db, &modules, rust, &relinked.changed)?;
    }
    if !read.is_empty() || !deleted.is_empty() {
        copies::read_shared(db, config, &projects, &texts)?;
        copies::find(db, &config.clones, session)?;
    }

    session.phases.enter(Phase::Stats);
    stamp(db, &changes.touched)?;
    if !is_idle {
        files.report(db, Mode::Incremental, started.elapsed(), session)?;
    }
    session.phases.enter(Phase::Other);
    rules::store(db, config)?;
    let coverage = if is_of_commit {
        modules.write_meta_of_commit(db, &inputs)?
    } else {
        // An edit that leaves the imports as they are changes nothing here.
        let (mut resolved, mut removed) = (Vec::new(), Vec::new());
        if edited.have_files_moved || edited.have_specifiers_changed || have_others_moved {
            resolved = [read, relinked.resolved].concat();
            removed = deleted.iter().cloned().collect();
        }
        modules.update_meta(db, &inputs, &mut import_folders, [&resolved, &removed], listed_at)?
    };

    session.phases.enter(Phase::Churn);
    let is_churn_kept = |stored: &Fingerprint| {
        added.is_empty() && (skips_churn || stored.churn == fingerprint.churn)
    };
    if matches!(scope, Scope::Part { .. }) {
        // Whoever reads the history needs the whole index.
        fingerprint.churn = String::new();
    } else if is_of_commit {
        // It has no history.
    } else if let Some(stored) = stored.filter(is_churn_kept) {
        fingerprint.churn = stored.churn;
    } else if !churn::update(db, config, &commit, &added, &mut |line| session.say(line))? {
        // The next run tries again.
        fingerprint.churn = String::new();
    }
    match scope {
        Scope::Project | Scope::Commit(_) => {
            set_meta(db, "last_indexed_commit", &commit)?;
            set_meta(db, "files_listed_at", &listed_at.to_string())?;
        }
        Scope::Named { is_index_partial: true } => {
            let included = find_files(config).map_or(0, |files| files.paths.len());
            coverage::add(db, &changes.changed, &[], included)?;
        }
        Scope::Named { is_index_partial: false } => {}
        Scope::Part { files, anchors, included } => coverage::add(db, &files, &anchors, included)?,
    }
    settings::store(db, config)?;
    set_meta(db, "index_fingerprint", &fingerprint.to_string())?;
    session.phases.enter(Phase::Commit);
    Ok(Indexed { mode: Mode::Incremental, files: files.files, deleted: deleted.len(), coverage })
}

/// The written imports first, because a name that a file imports isn't given to it.
fn relink(
    db: &Connection,
    modules: &Modules,
    moves: &Moves,
    has_changed: bool,
) -> rusqlite::Result<Relinked> {
    let mut relinked = modules.relink(db, moves)?;
    if has_changed || moves.other_commit.is_some() {
        relinked.changed.extend(codemap_modules::update_given(db)?);
    }
    Ok(relinked)
}

/// The files whose rows are new, and those that are gone.
struct Replaced {
    read: Vec<String>,
    /// Those of them that the index didn't have.
    added: FxHashSet<String>,
    deleted: FxHashSet<String>,
    files: Stored,
    /// What the others led to before.
    links: FxHashMap<String, ModuleLinks>,
}

fn replace_files(
    db: &Connection,
    config: &Config,
    changes: &Changes,
    projects: &Projects,
    names: &mut NameChanges,
    session: &mut Session,
) -> Result<Replaced, Problem> {
    let known = known_among(db, &changes.changed)?;
    let new = changes.changed.iter().filter(|path| !known.contains(*path));
    for path in changes.deleted.iter().chain(new) {
        names.come_or_go(path)?;
    }
    if !changes.deleted.is_empty() {
        delete(db, &changes.deleted)?;
        let count = changes.deleted.len();
        session.result(format!("  Removed {count} deleted files from index"));
    }
    let mut deleted: FxHashSet<String> = changes.deleted.iter().cloned().collect();
    let mut read = Vec::new();
    let mut links = FxHashMap::default();
    let mut store = FileStore::new(db)?;
    let mut files = read_files(db, config, &changes.changed, projects, session, |path, rows| {
        let is_known = known.contains(path);
        let Some(rows) = rows else {
            if is_known {
                names.come_or_go(path)?;
                deleted.insert(path.to_owned());
                delete(db, &[path.to_owned()])?;
            }
            return Ok(());
        };
        read.push(path.to_owned());
        if !is_known {
            return store.add(rows);
        }
        links.insert(path.to_owned(), ModuleLinks::read(db, path)?);
        let kept = names.replace(path, rows)?;
        store.replace(path, rows, &kept)
    })?;
    files.unreadable.extend(changes.unreadable.iter().cloned());
    files.unchanged = changes.unchanged;
    files.warn_unreadable(session);
    let added = read.iter().filter(|path| !known.contains(*path)).cloned().collect();
    Ok(Replaced { read, added, deleted, files, links })
}

/// Everything that is derived from the rows of the files, where it can be
/// another one now.
fn link(
    db: &Connection,
    modules: &Modules,
    reach: Reach,
    edited: &Edited,
    session: &mut Session,
) -> Result<(), Problem> {
    let have_cycles_changed = edited.have_files_moved
        || edited.have_edges_changed
        || can_type_links_change(db, &edited.take_other_names, &reach.moved_or_retyped)?;
    let have_chains_changed = edited.have_files_moved || reach.have_exports_moved;
    let mut names = ChangedNames::load(db, reach)?;
    session.phases.enter(Phase::Bindings);
    names.bind()?;
    if have_cycles_changed || have_chains_changed {
        let exports = ExportGraph::load(db)?;
        if have_cycles_changed {
            session.phases.enter(Phase::ModuleCycles);
            db.execute("DELETE FROM module_cycles", [])?;
            modules.write_cycles(db, &exports)?;
        }
        if have_chains_changed {
            session.phases.enter(Phase::ReExportChains);
            db.execute("DELETE FROM re_export_chains", [])?;
            write_re_export_chains(db, &exports)?;
        }
    }
    session.phases.enter(Phase::Heritage);
    names.resolve_heritage()?;
    session.phases.enter(Phase::Calls);
    names.resolve_calls(&mut |file, source| modules.is_library(file, source))?;
    Ok(())
}

/// `codemap --files`: the index of all others stays as it is. Without an index,
/// it holds only these.
pub(crate) fn write_files(
    config: &Config,
    paths: &[String],
    session: &mut Session,
) -> Result<Indexed, Problem> {
    write_some(config, paths, None, session)
}

/// Adds the files that an answer needs to an index that doesn't hold the whole
/// project, or begins one. Nothing if a new index has to be made.
pub(crate) fn write_part(
    config: &Config,
    part: &Part,
    session: &mut Session,
) -> Result<Option<Indexed>, Problem> {
    let needed: FxHashSet<&str> = part.files.iter().map(String::as_str).collect();
    let mut held = held_files(config)?;
    held.retain(|path| !needed.contains(path.as_str()));
    // Reading it again wouldn't remove its rows.
    let has_left = |path: &String| !part.project.contains(path) && config.root.join(path).exists();
    if held.iter().any(has_left) {
        return Ok(None);
    }
    let files = [part.files.clone(), held].concat();
    let scope = Scope::Part {
        files: files.clone(),
        anchors: part.anchors.clone(),
        included: part.project.len(),
    };
    let indexed = write_some(config, &files, Some(scope), session)?;
    Ok(Some(match indexed.mode {
        Mode::Full => indexed,
        _ => Indexed { mode: Mode::Scoped, files: files.len(), ..indexed },
    }))
}

/// The files of an index that may lack others.
fn held_files(config: &Config) -> rusqlite::Result<Vec<String>> {
    if !config.database.exists() {
        return Ok(Vec::new());
    }
    let db = codemap_db::open_read_only(&config.database)?;
    if codemap_db::is_outdated(&db)? || !db.table_exists(None, "files")? {
        return Ok(Vec::new());
    }
    db.prepare("SELECT path FROM files ORDER BY path")?.query_map([], |row| row.get(0))?.collect()
}

/// Without a `scope`, somebody has named the files.
fn write_some(
    config: &Config,
    paths: &[String],
    scope: Option<Scope>,
    session: &mut Session,
) -> Result<Indexed, Problem> {
    let listed_at = now();
    let mut draft = None;
    if config.database.exists() {
        let db = codemap_db::open_read_only(&config.database)?;
        if codemap_db::is_outdated(&db)? {
            let config = settings::with_stored(&db, config);
            drop(db);
            session.detail(Unusable::Outdated.reason());
            session.result(REQUESTED);
            return write_new(&config, paths, session);
        }
        if !db.table_exists(None, "files")? {
            draft = Some(Draft::new(config)?);
        }
    } else {
        draft = Some(Draft::new(config)?);
    }
    let project = config;
    let config = draft.as_ref().map_or(config, Draft::config);
    let mut db = if draft.is_some() {
        codemap_db::open(&config.database)?
    } else {
        codemap_db::open_existing(&config.database)?
    };
    let config = &settings::with_stored(&db, config);
    if draft.is_some() {
        codemap_db::update(&mut db, 0, |db| -> rusqlite::Result<()> {
            codemap_db::create_tables(db)?;
            codemap_db::create_indexes(db)?;
            codemap_db::create_link_indexes(db)?;
            set_meta(db, "schema_version", codemap_db::SCHEMA_VERSION)?;
            settings::store(db, config)
        })?;
    }
    let Some(snapshot) = look_at(&db, config, paths, listed_at)? else {
        let config = Config { database: project.database.clone(), ..config.clone() };
        drop(db);
        return write_new(&config, paths, session);
    };
    let is_index_partial = coverage::state(&db)?.is_none_or(|state| state != "full");
    let scope = scope.unwrap_or(Scope::Named { is_index_partial });
    session.result(format!("  Targeted reindex: {} files", paths.len()));
    let plan = Plan { snapshot, skips_churn: false, scope, moved: Vec::new() };
    let indexed = write_changes(db, config, plan, session)?;
    draft.map_or(Ok(()), Draft::finish)?;
    Ok(indexed)
}

/// Nothing if the index was made in another way.
fn look_at(
    db: &Connection,
    config: &Config,
    paths: &[String],
    listed_at: i64,
) -> rusqlite::Result<Option<Snapshot>> {
    let stored = codemap_db::meta(db, "index_fingerprint")?.and_then(|text| text.parse().ok());
    let commit = git::head(&config.root);
    let known_to_git = inspect::tracked_manifests(db)?;
    let (inputs, fingerprint) = fingerprint::read(config, &known_to_git, None, &commit);
    let is_moved = inspect::is_moved(db, config)?;
    let is_usable = stored
        .as_ref()
        .is_none_or(|stored: &Fingerprint| stored.extraction == fingerprint.extraction);
    if is_moved || !is_usable || settings::have_clones_changed(db, config)? {
        return Ok(None);
    }
    let changes = find_among(db, config, paths)?;
    Ok(Some(Snapshot { listed_at, commit, inputs, fingerprint, stored, is_moved, changes }))
}

fn known_among(db: &Connection, paths: &[String]) -> rusqlite::Result<FxHashSet<String>> {
    let list = serde_json::Value::from(paths).to_string();
    db.prepare("SELECT path FROM files WHERE path IN (SELECT value FROM json_each(?))")?
        .query_map([list], |row| row.get(0))?
        .collect()
}

fn delete(db: &Connection, paths: &[String]) -> rusqlite::Result<()> {
    let list = serde_json::Value::from(paths).to_string();
    db.prepare_cached("DELETE FROM files WHERE path IN (SELECT value FROM json_each(?))")?
        .execute([list])?;
    Ok(())
}

/// They were written again as they were, so nobody has to read them next time.
fn stamp(db: &Connection, touched: &[(String, i64)]) -> rusqlite::Result<()> {
    let mut update = db.prepare_cached("UPDATE files SET last_modified = ? WHERE path = ?")?;
    touched.iter().try_for_each(|(path, at)| update.execute((at, path)).map(drop))
}

/// What an update does to the links between files.
#[derive(Default)]
struct Edited {
    /// A file is new or gone, or an unread one leads elsewhere.
    have_files_moved: bool,
    have_edges_changed: bool,
    have_specifiers_changed: bool,
    /// Files that import other names than before.
    take_other_names: Vec<String>,
}

#[expect(clippy::iter_over_hash_type, reason = "the order doesn't matter")]
fn compare_links(
    db: &Connection,
    before: &FxHashMap<String, ModuleLinks>,
) -> rusqlite::Result<Edited> {
    let mut edited = Edited::default();
    for (path, before) in before {
        let now = ModuleLinks::read(db, path)?;
        edited.have_edges_changed |= now.edges != before.edges;
        edited.have_specifiers_changed |= now.specifiers != before.specifiers;
        if now.brought != before.brought {
            edited.take_other_names.push(path.clone());
        }
    }
    Ok(edited)
}
