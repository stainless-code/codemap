use std::env;
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::Path;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use codemap_clones::Found;
use codemap_db::rusqlite::{self, Connection, ErrorCode};
use codemap_db::{FileStore, SCHEMA_VERSION, set_meta};
use codemap_modules::{
    Coverage, ExportGraph, Fingerprint, Modules, Moved, ResolverInputs, write_re_export_chains,
};
use codemap_names::Names;
use codemap_project::config::{Boundary, Clones, DEFAULT_INCLUDE, Rule};
use codemap_project::{
    Config, Files as ProjectFiles, Refusal, find_files, find_files_of_commit, git,
    no_match_message, state,
};
use codemap_text::js;

use crate::churn::Churn;
use crate::phases::{Phase, Phases};
use crate::pool::{Finished, Pool};
use crate::read::{Attempt, Content, Files, Unreadable, is_stylesheet, positive_number, read};
use crate::{Line, Lock, fingerprint, now, settings};

/// Others can see how far a run is, but not after each file.
const PROGRESS_EVERY: usize = 250;
/// More don't help, because one thread writes all rows.
const MAX_THREADS: usize = 8;
/// For measuring: how long the first index takes when it is written like the
/// later ones, through the log of SQLite.
const LOG_THE_FIRST_INDEX: &str = "CODEMAP_LOG_FIRST_INDEX";
const RULER: &str = "  ───────────────────────────────────";

#[derive(Debug)]
pub enum Problem {
    Refusal(Refusal),
    Database(rusqlite::Error),
    Io(io::Error),
}

impl From<Refusal> for Problem {
    fn from(refusal: Refusal) -> Self {
        Self::Refusal(refusal)
    }
}

impl From<rusqlite::Error> for Problem {
    fn from(error: rusqlite::Error) -> Self {
        Self::Database(error)
    }
}

impl From<io::Error> for Problem {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Refusal(refusal) => refusal.fmt(formatter),
            Self::Database(error) => formatter.write_str(&codemap_db::message(error)),
            Self::Io(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for Problem {}

/// `codemap --full`: a new index, from all files.
///
/// With `measures`, it says at the end how much each part has cost.
pub fn run_full(
    config: &Config,
    measures: bool,
    report: &mut dyn FnMut(Line),
) -> Result<(), Problem> {
    let mut lock = Lock::acquire(&config.state_dir, report)?;
    let started = Instant::now();
    let mut phases = Phases::start(measures)?;
    let Indexed { coverage, .. } = write_new(config, &mut lock, &mut phases, report)?;
    report_coverage(&coverage, report);
    phases.finish(report);

    let db = codemap_db::open_read_only(&config.database)?;
    let files: i64 = db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))?;
    let size: i64 = db.query_row(
        "SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()",
        [],
        |row| row.get(0),
    )?;
    report(Line::Result(format!(
        "  Indexed {files} {} in {} · {} database · {}",
        if files == 1 { "file" } else { "files" },
        duration(started.elapsed()),
        bytes(size),
        share_resolved(&coverage),
    )));
    Ok(())
}

/// The first index of a commit that was written into the folder `config.root`.
/// It has no history. `moved` leads what is installed for the project into this
/// folder.
pub fn index_commit(config: &Config, commit: &str, moved: &[Moved]) -> Result<(), Problem> {
    let mut lock = Lock::acquire(&config.state_dir, &mut |_| {})?;
    let mut phases = Phases::start(false)?;
    let run = Run::prepare_commit(config, commit, moved);
    codemap_db::create(&config.database, |db| run.write(db, &mut lock, &mut phases, &mut |_| {}))?;
    Ok(())
}

/// What a run has done.
pub(crate) struct Indexed {
    /// Files that were read.
    pub(crate) files: usize,
    pub(crate) coverage: Coverage,
}

/// Reads all files. Whoever calls this holds the lock.
pub(crate) fn write_new(
    config: &Config,
    lock: &mut Lock,
    phases: &mut Phases,
    report: &mut dyn FnMut(Line),
) -> Result<Indexed, Problem> {
    if let Some(folder) = config.database.parent() {
        fs::create_dir_all(folder).map_err(|error| state::cannot_write(folder, &error))?;
    }
    let listed_at = now();
    let is_first = !config.database.exists() && env::var_os(LOG_THE_FIRST_INDEX).is_none();
    if is_first {
        let run = Run::prepare(config, listed_at, phases, report)?;
        codemap_db::create(&config.database, |db| run.write(db, lock, phases, report))
    } else {
        rebuild(config, listed_at, lock, phases, report)
    }
}

/// Replaces an index that others may be reading.
fn rebuild(
    config: &Config,
    listed_at: i64,
    lock: &mut Lock,
    phases: &mut Phases,
    report: &mut dyn FnMut(Line),
) -> Result<Indexed, Problem> {
    let mut db = codemap_db::open(&config.database)?;
    db.busy_timeout(Duration::from_secs(1))?;
    let is_outdated = codemap_db::is_outdated(&db)?;
    let config = settings::with_stored(&db, config);
    if is_outdated {
        report(Line::Detail("  Index schema changed, rebuilding...".to_owned()));
        if !codemap_db::erase(&mut db)? {
            return Err(Refusal("The index of an older version can't be removed, because another program is reading it. Stop that program, for example an older Codemap server, then run the command again.".to_owned()).into());
        }
    }
    let run = Run::prepare(&config, listed_at, phases, report)?;
    codemap_db::rebuild(&mut db, |db| run.write(db, lock, phases, report))
}

fn collect(config: &Config, report: &mut dyn FnMut(Line)) -> Result<ProjectFiles, Refusal> {
    let files = find_files(config)?;
    if files.paths.is_empty() && files.bundled == 0 && config.include != DEFAULT_INCLUDE {
        report(Line::Detail(no_match_message(&config.include)));
    }
    if files.bundled > 0 {
        report(Line::Result(format!(
            "  Left out {} bundled or minified files. To index them, set skipBundledFiles to false.",
            files.bundled
        )));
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
    /// Nothing for a commit, which has no history.
    churn: Option<Churn>,
    moved: &'a [Moved],
    inputs: ResolverInputs,
    fingerprint: Fingerprint,
}

impl<'a> Run<'a> {
    fn prepare(
        config: &'a Config,
        listed_at: i64,
        phases: &mut Phases,
        report: &mut dyn FnMut(Line),
    ) -> Result<Self, Problem> {
        let commit = git::head(&config.root);
        report(Line::Result("  Full rebuild requested...".to_owned()));
        phases.enter(Phase::Collect);
        let ProjectFiles { paths, known_to_git, .. } = collect(config, report)?;
        phases.enter(Phase::Other);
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
            churn: Some(churn),
            moved: &[],
            inputs,
            fingerprint,
        })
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
            churn: None,
            moved,
            inputs,
            fingerprint,
        }
    }

    /// Everything between the first and the last row, in one transaction.
    fn write(
        self,
        db: &Connection,
        lock: &mut Lock,
        phases: &mut Phases,
        report: &mut dyn FnMut(Line),
    ) -> Result<Indexed, Problem> {
        codemap_db::drop_index(db)?;
        codemap_db::create_tables(db)?;
        let files = self.store_files(db, lock, phases, report)?;
        let tsconfig = fingerprint::tsconfig(self.config);
        let modules = Modules::of_commit(&self.config.root, tsconfig, self.moved);
        // Before the lookup indexes, which would have to follow each change.
        phases.enter(Phase::Insert);
        modules.resolve_imports(db)?;
        phases.enter(Phase::IndexCreate);
        codemap_db::create_indexes(db)?;
        phases.enter(Phase::Other);
        self.store_meta(db)?;
        modules.write_packages(db)?;
        phases.enter(Phase::ModuleCycles);
        let exports = ExportGraph::load(db)?;
        modules.write_cycles(db, &exports)?;
        phases.enter(Phase::ReExportChains);
        write_re_export_chains(db, &exports)?;
        drop(exports);
        phases.enter(Phase::Bindings);
        let mut names = Names::load(db)?;
        names.bind()?;
        phases.enter(Phase::Heritage);
        names.resolve_heritage()?;
        phases.enter(Phase::Calls);
        names.resolve_calls(&mut |file, source| modules.is_library(file, source))?;
        drop(names);
        phases.enter(Phase::IndexCreate);
        codemap_db::create_link_indexes(db)?;
        if self.config.clones.enabled {
            phases.enter(Phase::Clones);
            find_copies(db, &self.config.clones, report)?;
        }
        phases.enter(Phase::Stats);
        self.report_files(db, &files, report)?;
        phases.enter(Phase::Other);
        store_rules(db, self.config)?;
        phases.enter(Phase::Stats);
        let coverage = modules.write_meta(db, &self.inputs, self.listed_at)?;
        phases.enter(Phase::Churn);
        let is_churn_read = match self.churn {
            Some(churn) => churn.store(db, self.config, report)?,
            None => true,
        };
        let mut fingerprint = self.fingerprint;
        if !(is_churn_read || self.commit.is_empty() && self.config.churn.file.is_none()) {
            // The next run tries again.
            fingerprint.churn = String::new();
        }
        set_meta(db, "index_fingerprint", &fingerprint.to_string())?;
        phases.enter(Phase::Commit);
        Ok(Indexed { files: files.files, coverage })
    }

    fn store_files(
        &self,
        db: &Connection,
        lock: &mut Lock,
        phases: &mut Phases,
        report: &mut dyn FnMut(Line),
    ) -> Result<Stored, Problem> {
        let total = self.paths.len();
        let root = &self.config.root;
        let files = Arc::new(Files {
            root: root.clone(),
            paths: self.paths.clone(),
            wants_clone_tokens: self.config.clones.enabled,
        });
        let mut pool = Pool::start(Arc::clone(&files), total, threads())?;
        let mut store = FileStore::new(db)?;
        let mut stored = Stored::default();
        for (index, path) in self.paths.iter().enumerate() {
            if index % PROGRESS_EVERY == 0 {
                lock.report_progress(index, total);
            }
            phases.enter(Phase::Parse);
            let finished = pool.next()?.expect("one for each path");
            phases.enter(Phase::Insert);
            if let Finished::Crashed(reason) = &finished {
                self.log_error(path, &format!("the parser panicked: {reason}"));
            }
            let content = match content_of(root, path, finished) {
                Ok(content) => content,
                Err(Unreadable { reason }) => {
                    stored.unreadable.extend(reason.map(|reason| (path.clone(), reason)));
                    continue;
                }
            };
            phases.add_parsed(path, content.took);
            if let Some(reason) = &content.failure {
                stored.failures += 1;
                self.report_error(path, reason, report);
            }
            if let Some((content_hash, tokens)) = &content.clone_tokens {
                codemap_clones::store_tokens(db, content_hash, tokens)?;
            }
            match store.add(&content.rows) {
                Err(error) if error.sqlite_error_code() == Some(ErrorCode::ConstraintViolation) => {
                    self.report_error(path, &error.to_string(), report);
                }
                added => added?,
            }
            stored.files += 1;
        }
        phases.enter(Phase::Other);
        if let [(_, reason), ..] = &stored.unreadable[..] {
            let count = stored.unreadable.len();
            let paths = first_paths(stored.unreadable.iter().map(|(path, _)| path), count);
            report(Line::Note(format!(
                "Warning: {count} file(s) could not be read ({reason}): {paths}"
            )));
        }
        Ok(stored)
    }

    fn report_error(&self, path: &str, reason: &str, report: &mut dyn FnMut(Line)) {
        report(Line::Note(format!("  Parse error in {path}: {reason}")));
        self.log_error(path, reason);
    }

    fn log_error(&self, path: &str, reason: &str) {
        let line = reason.replace(['\t', '\n'], " ");
        let line = format!("{}\t{path}\t{line}\n", js::iso_time(now()));
        let log = self.config.state_dir.join("errors.log");
        let opened = OpenOptions::new().create(true).append(true).open(log);
        // The index says the same, so it goes on without the log.
        drop(opened.and_then(|mut log| log.write_all(line.as_bytes())));
    }

    fn store_meta(&self, db: &Connection) -> rusqlite::Result<()> {
        let files: i64 = db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))?;
        let has_clones = if self.config.clones.enabled { "1" } else { "0" };
        for (key, value) in [
            ("schema_version", SCHEMA_VERSION),
            ("clones_enabled", has_clones),
            ("last_indexed_commit", &self.commit),
            ("indexed_at", &js::iso_time(now())),
            ("file_count", &files.to_string()),
            ("project_root", &self.config.root.to_string_lossy()),
            ("files_listed_at", &self.listed_at.to_string()),
            ("index_coverage", "full"),
        ] {
            set_meta(db, key, value)?;
        }
        settings::store(db, self.config)
    }

    fn report_files(
        &self,
        db: &Connection,
        stored: &Stored,
        report: &mut dyn FnMut(Line),
    ) -> rusqlite::Result<()> {
        let elapsed = self.started.elapsed().as_millis();
        let counts = count_rows(db)?;
        let failed: Vec<String> = db
            .prepare("SELECT DISTINCT file_path FROM parse_errors ORDER BY file_path")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        if !failed.is_empty() {
            let count = failed.len();
            report(Line::Note(format!(
                "Warning: {count} file(s) with parse errors: {}",
                first_paths(failed.iter(), count)
            )));
        }
        let failures = match stored.failures {
            0 => String::new(),
            count => format!(", {count} parse failures"),
        };
        report(Line::Result("\n  Codemap (full rebuild)".to_owned()));
        report(Line::Result(format!(
            "  {} files indexed, 0 unchanged{failures}, {elapsed}ms",
            stored.files
        )));
        report(Line::Result(RULER.to_owned()));
        for (name, count) in counts {
            let name = format!("{name}:");
            report(Line::Result(format!("  {name:<14}{count}")));
        }
        report(Line::Result(String::new()));
        Ok(())
    }
}

#[derive(Default)]
struct Stored {
    files: usize,
    failures: usize,
    unreadable: Vec<(String, String)>,
}

fn report_coverage(coverage: &Coverage, report: &mut dyn FnMut(Line)) {
    let mut print = |line: String| report(Line::Result(line));
    print("  Resolution coverage".to_owned());
    print(RULER.to_owned());
    for (name, count) in [
        ("resolved:", coverage.resolved),
        ("external:", coverage.external),
        ("not_indexed:", coverage.not_indexed),
        ("unresolved:", coverage.unresolved),
    ] {
        print(format!("  {name:<14}{count}"));
    }
    let percent = coverage.unresolved_ratio() * 100.0;
    print(format!("  {percent:.1}% of local imports lack graph edges"));
    for (title, specifiers) in [
        ("Top unresolved specifiers", &coverage.top_unresolved),
        ("Top non-indexed specifiers", &coverage.top_not_indexed),
    ] {
        if specifiers.is_empty() {
            continue;
        }
        print(RULER.to_owned());
        print(format!("  {title}"));
        for (specifier, count) in specifiers {
            print(format!("    {specifier:<30}{count}"));
        }
    }
    print(String::new());
}

fn share_resolved(coverage: &Coverage) -> String {
    if coverage.resolved + coverage.unresolved + coverage.not_indexed == 0 {
        return "no local imports".to_owned();
    }
    let percent = (1.0 - coverage.unresolved_ratio()) * 100.0;
    format!("{percent:.1}% of local imports resolved")
}

pub(crate) fn threads() -> usize {
    let wanted = positive_number("CODEMAP_PARSE_WORKERS").and_then(|count| count.try_into().ok());
    let available = thread::available_parallelism().map_or(4, usize::from);
    wanted.map_or_else(|| available.clamp(2, MAX_THREADS), |count: usize| count.min(32))
}

fn content_of(
    root: &Path,
    path: &str,
    finished: Finished<Result<Content, Unreadable>>,
) -> Result<Content, Unreadable> {
    match finished {
        Finished::Read(content) => content,
        Finished::Crashed(_) => {
            let parser = if is_stylesheet(path) { "CSS parser" } else { "parser" };
            read(root, path, Attempt::Crashed(&format!("the {parser} crashed on this file")), false)
        }
        Finished::TimedOut(limit) => {
            let failure = format!("parse timed out after {}ms", limit.as_millis());
            read(root, path, Attempt::TimedOut(&failure), false)
        }
    }
}

fn first_paths<'a>(paths: impl Iterator<Item = &'a String>, count: usize) -> String {
    const SHOWN: usize = 5;
    let shown: Vec<&str> = paths.take(SHOWN).map(String::as_str).collect();
    let more = if count > SHOWN { ", ..." } else { "" };
    format!("{}{more}", shown.join(", "))
}

fn find_copies(
    db: &Connection,
    config: &Clones,
    report: &mut dyn FnMut(Line),
) -> rusqlite::Result<()> {
    let Clones { min_tokens, mode, .. } = config;
    let Found { groups, instances } = codemap_clones::find_copies(db, *min_tokens)?;
    report(Line::Detail(format!(
        "[clones] {groups} groups / {instances} instances (mode={mode}, min_tokens={min_tokens})"
    )));
    Ok(())
}

fn store_rules(db: &Connection, config: &Config) -> rusqlite::Result<()> {
    for Boundary { name, from_glob, to_glob, action } in &config.boundaries {
        db.prepare_cached(
            "INSERT INTO boundary_rules (name, from_glob, to_glob, action) VALUES (?, ?, ?, ?)",
        )?
        .execute([name, from_glob, to_glob, action])?;
    }
    for rule in &config.rules {
        match rule {
            Rule::BannedImport { name, from, source, message } => db
                .prepare_cached(
                    "INSERT INTO banned_import_rules (name, from_glob, source_glob, message) VALUES (?, ?, ?, ?)",
                )?
                .execute(rusqlite::params![name, from, source, message])?,
            Rule::BannedCall { name, from, callee, message } => db
                .prepare_cached(
                    "INSERT INTO banned_call_rules (name, from_glob, callee_glob, message) VALUES (?, ?, ?, ?)",
                )?
                .execute(rusqlite::params![name, from, callee, message])?,
        };
    }
    for glob in &config.entry_files {
        db.prepare_cached("INSERT OR IGNORE INTO entry_file_globs (glob) VALUES (?)")?
            .execute([glob])?;
    }
    Ok(())
}

fn count_rows(db: &Connection) -> rusqlite::Result<Vec<(&'static str, i64)>> {
    [
        ("files", "files"),
        ("symbols", "symbols"),
        ("imports", "imports"),
        ("exports", "exports"),
        ("components", "components"),
        ("dependencies", "dependencies"),
        ("markers", "markers"),
        ("type_members", "type_members"),
        ("type_heritage", "type_heritage"),
        ("calls", "calls"),
        ("css_vars", "css_variables"),
        ("css_classes", "css_classes"),
        ("css_keyframes", "css_keyframes"),
        ("scopes", "scopes"),
        ("references", "references"),
        ("bindings", "bindings"),
        ("import_specifiers", "import_specifiers"),
        ("function_params", "function_params"),
        ("runtime_markers", "runtime_markers"),
        ("test_suites", "test_suites"),
        ("re_export_chains", "re_export_chains"),
        ("module_cycles", "module_cycles"),
        ("dynamic_imports", "dynamic_imports"),
        ("file_metrics", "file_metrics"),
        ("file_churn", "file_churn"),
    ]
    .into_iter()
    .map(|(name, table)| {
        let count =
            db.query_row(&format!("SELECT count(*) FROM \"{table}\""), [], |row| row.get(0))?;
        Ok((name, count))
    })
    .collect()
}

fn duration(elapsed: Duration) -> String {
    if elapsed.as_millis() < 1000 {
        format!("{}ms", elapsed.as_millis())
    } else {
        format!("{:.1}s", elapsed.as_secs_f64())
    }
}

#[expect(clippy::cast_precision_loss, reason = "shown with one digit")]
fn bytes(size: i64) -> String {
    if size < 1024 {
        return format!("{size} B");
    }
    let mut value = size as f64 / 1024.0;
    let mut unit = "KB";
    for larger in ["MB", "GB"] {
        if value >= 1024.0 {
            value /= 1024.0;
            unit = larger;
        }
    }
    let digits = usize::from(value < 10.0);
    format!("{value:.digits$} {unit}")
}
