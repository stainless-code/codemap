//! A new index, from all files.

use std::sync::Arc;
use std::time::{Duration, Instant};
use std::{env, fs};

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{Erased, FileStore, SCHEMA_VERSION, set_meta};
use codemap_modules::{
    ExportGraph, Fingerprint, Modules, Moved, ResolverInputs, write_re_export_chains,
};
use codemap_names::{Names, link_rust};
use codemap_project::config::is_default_include;
use codemap_project::{
    Config, Files as ProjectFiles, Included, Refusal, find_files, find_files_of_commit, git,
    no_match_message, repositories_left_out, state,
};
use codemap_text::js;

use crate::churn::{Churn, Stored};
use crate::commit::CommitToIndex;
use crate::files::read_files;
use crate::fingerprint::Languages;
use crate::part::Part;
use crate::phases::Phase;
use crate::run::{Indexed, Mode, Problem};
use crate::session::Session;
use crate::{Line, after_now, copies, coverage, fingerprint, now, rules, settings};

/// For measuring: how long the first index takes when it is written like the
/// later ones, through the log of SQLite.
const LOG_THE_FIRST_INDEX: &str = "CODEMAP_LOG_FIRST_INDEX";

/// `named` are files that count although the config may leave them out. Whoever
/// calls this holds the lock.
pub(crate) fn write_new(
    config: &Config,
    named: &[String],
    session: &mut Session,
) -> Result<Indexed, Problem> {
    // Whoever begins makes the state folder, see `state::prepare_in`.
    let folder = config.database.parent();
    if let Some(folder) = folder.filter(|folder| !folder.starts_with(&config.state_dir)) {
        fs::create_dir_all(folder).map_err(|error| state::cannot_write(folder, &error))?;
    }
    let listed_at = after_now();
    let is_first = !config.database.exists() && env::var_os(LOG_THE_FIRST_INDEX).is_none();
    if is_first {
        let run = Run::prepare(config, named, listed_at, session)?;
        codemap_db::create(&config.database, |db| run.write(db, session))
    } else {
        rebuild(config, named, listed_at, session)
    }
}

/// A new index that is gone after the answer, of the whole project or a part.
///
/// It neither reads nor writes the one of the project. Gives also how many files
/// it has.
pub fn index_in_memory(
    config: &Config,
    part: Option<&Part>,
    report: &mut dyn FnMut(Line),
) -> Result<(Connection, usize), Problem> {
    let mut session = Session::alone(report);
    let run = match part {
        Some(part) => Run::prepare_part(config, part),
        None => Run::prepare(config, &[], now(), &mut session)?,
    };
    let (db, indexed) = codemap_db::create_in_memory(|db| -> Result<_, Problem> {
        let indexed = run.write(db, &mut session)?;
        if let Some(Part { files, anchors, project }) = part {
            coverage::add(db, files, anchors, project.len())?;
        }
        Ok(indexed)
    })?;
    Ok((db, indexed.files))
}

/// Takes the place of a copy that didn't work out.
pub(crate) fn write_new_of_commit(
    CommitToIndex { config, commit, moved, .. }: CommitToIndex,
    session: &mut Session,
) -> Result<Indexed, Problem> {
    let run = Run::prepare_commit(config, commit, moved);
    codemap_db::create(&config.database, |db| run.write(db, session))
}

/// Replaces an index that others may be reading.
fn rebuild(
    config: &Config,
    named: &[String],
    listed_at: i64,
    session: &mut Session,
) -> Result<Indexed, Problem> {
    let mut db = codemap_db::open(&config.database)?;
    db.busy_timeout(Duration::from_secs(1))?;
    let config = settings::with_stored(&db, config);
    if codemap_db::is_outdated(&db)? || codemap_db::is_of_unknown_version(&db)? {
        let Erased { is_gone, lost } = codemap_db::erase(&mut db)?;
        if !lost.is_empty() {
            session.say(Line::Note(format!(
                "Warning: the index of an older version was made anew, but this version can't read what it had saved in {}.",
                lost.join(", ")
            )));
        }
        if !is_gone {
            return Err(Refusal("The index of an older version can't be removed, because another program is reading it. Stop that program, for example an older Codemap server, then run the command again.".to_owned()).into());
        }
    }
    let run = Run::prepare(&config, named, listed_at, session)?;
    codemap_db::rebuild(&mut db, |db| run.write(db, session))
}

fn collect(config: &Config, session: &mut Session) -> Result<ProjectFiles, Refusal> {
    let files = find_files(config)?;
    if files.paths.is_empty() && files.bundled == 0 && !is_default_include(&config.include) {
        session.detail(no_match_message(&config.include));
    }
    if files.bundled > 0 {
        session.result(format!(
            "  Left out {} bundled or minified files. To index them, set skipBundledFiles to false.",
            files.bundled
        ));
    }
    if !session.is_quiet
        && let Some(note) = repositories_left_out(config, Some(&files))
    {
        session.result(format!("  {note}"));
    }
    Ok(files)
}

struct Run<'a> {
    config: &'a Config,
    /// `""` without one.
    commit: String,
    listed_at: i64,
    started: Instant,
    paths: Vec<String>,
    is_of_commit: bool,
    /// Nothing for a commit, which has no history.
    churn: Option<Churn>,
    moved: &'a [Moved],
    inputs: ResolverInputs,
    fingerprint: Fingerprint,
}

impl<'a> Run<'a> {
    fn prepare(
        config: &'a Config,
        named: &[String],
        listed_at: i64,
        session: &mut Session,
    ) -> Result<Self, Problem> {
        let commit = git::head(&config.root);
        session.phases.enter(Phase::Collect);
        let ProjectFiles { mut paths, known_to_git, .. } = collect(config, session)?;
        let mut included = Included::new(config);
        let mut is_left_out = |path: &&String| !paths.contains(path) && included.is_readable(path);
        let left_out: Vec<String> = named.iter().filter(&mut is_left_out).cloned().collect();
        paths.extend(left_out);
        paths.sort_unstable_by(|a, b| js::compare(a, b));
        session.phases.enter(Phase::Other);
        let churn = Churn::start(config, Arc::new(paths.iter().cloned().collect()))?;
        // Before the files: what changes from here on is seen by the next run.
        let (inputs, fingerprint) = fingerprint::read(config, &known_to_git, None, &commit);
        let started = Instant::now();
        Ok(Self {
            config,
            commit,
            listed_at,
            started,
            paths,
            is_of_commit: false,
            churn: Some(churn),
            moved: &[],
            inputs,
            fingerprint,
        })
    }

    /// Whoever reads the history needs the whole project.
    fn prepare_part(config: &'a Config, part: &Part) -> Self {
        let listed_at = now();
        let commit = git::head(&config.root);
        let (inputs, fingerprint) = fingerprint::read(config, &part.project, None, &commit);
        Self {
            config,
            commit,
            listed_at,
            started: Instant::now(),
            paths: part.files.clone(),
            is_of_commit: false,
            churn: None,
            moved: &[],
            inputs,
            fingerprint,
        }
    }

    fn prepare_commit(config: &'a Config, commit: &str, moved: &'a [Moved]) -> Self {
        let listed_at = now();
        let ProjectFiles { paths, known_to_git, .. } = find_files_of_commit(config);
        let (inputs, fingerprint) = fingerprint::read(config, &known_to_git, None, "");
        Self {
            config,
            commit: commit.to_owned(),
            listed_at,
            started: Instant::now(),
            paths,
            is_of_commit: true,
            churn: None,
            moved,
            inputs,
            fingerprint,
        }
    }

    /// Everything between the first and the last row, in one transaction.
    fn write(self, db: &Connection, session: &mut Session) -> Result<Indexed, Problem> {
        codemap_db::drop_index(db)?;
        codemap_db::create_tables(db)?;
        let languages = Languages::new(self.config, &self.inputs);
        let mut store = FileStore::new(db)?;
        let files = read_files(
            db,
            self.config,
            &self.paths,
            languages.python.as_ref(),
            session,
            |_, rows| rows.map_or(Ok(()), |rows| store.add(rows)),
        )?;
        drop(store);
        files.warn_unreadable(session);
        let tsconfig = fingerprint::tsconfig(self.config);
        let modules = Modules::of_commit(&self.config.root, tsconfig, self.moved);
        let modules = languages.add_to(modules);
        // Before the lookup indexes, which would have to follow each change.
        session.phases.enter(Phase::Insert);
        modules.resolve_imports(db)?;
        session.phases.enter(Phase::IndexCreate);
        codemap_db::create_indexes(db)?;
        session.phases.enter(Phase::Other);
        self.store_meta(db)?;
        modules.write_packages(db)?;
        session.phases.enter(Phase::ModuleCycles);
        let exports = ExportGraph::load(db)?;
        modules.write_cycles(db, &exports)?;
        session.phases.enter(Phase::ReExportChains);
        write_re_export_chains(db, &exports)?;
        drop(exports);
        session.phases.enter(Phase::Bindings);
        let mut names = Names::load(db)?;
        names.bind()?;
        session.phases.enter(Phase::Heritage);
        names.resolve_heritage()?;
        session.phases.enter(Phase::Calls);
        names.resolve_calls(&mut |file, source| modules.is_library(file, source))?;
        drop(names);
        if let Some(crates) = languages.crates() {
            link_rust(db, crates, None)?;
        }
        session.phases.enter(Phase::IndexCreate);
        codemap_db::create_link_indexes(db)?;
        copies::find(db, &self.config.clones, session)?;
        session.phases.enter(Phase::Stats);
        files.report(db, Mode::Full, self.started.elapsed(), session)?;
        session.phases.enter(Phase::Other);
        rules::store(db, self.config)?;
        session.phases.enter(Phase::Stats);
        let coverage = if self.is_of_commit {
            modules.write_meta_of_commit(db, &self.inputs)?
        } else {
            modules.write_meta(db, &self.inputs, self.listed_at)?
        };
        session.phases.enter(Phase::Churn);
        let is_churn_read = match self.churn {
            Some(churn) => {
                let stored = churn.store(db, self.config, &mut |line| session.say(line))?;
                stored == Stored::AsWanted
            }
            None => true,
        };
        let mut fingerprint = self.fingerprint;
        if !(is_churn_read || self.commit.is_empty() && self.config.churn.file.is_none()) {
            // The next run tries again.
            fingerprint.churn = String::new();
        }
        set_meta(db, "index_fingerprint", &fingerprint.to_string())?;
        session.phases.enter(Phase::Commit);
        Ok(Indexed { mode: Mode::Full, files: files.files, deleted: 0, coverage })
    }

    fn store_meta(&self, db: &Connection) -> rusqlite::Result<()> {
        for (key, value) in [
            ("schema_version", SCHEMA_VERSION),
            ("last_indexed_commit", &self.commit),
            ("files_listed_at", &self.listed_at.to_string()),
            ("index_coverage", "full"),
        ] {
            set_meta(db, key, value)?;
        }
        store_facts(db, self.config)
    }
}

/// What every run writes about itself.
pub(crate) fn store_facts(db: &Connection, config: &Config) -> rusqlite::Result<()> {
    let files: i64 = db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))?;
    set_meta(db, "indexed_at", &js::iso_time(now()))?;
    set_meta(db, "file_count", &files.to_string())?;
    set_meta(db, "project_root", &config.root.to_string_lossy())?;
    settings::store(db, config)
}
