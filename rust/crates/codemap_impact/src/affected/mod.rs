//! Which test files a change concerns, by what they import.

mod by_path;
mod computed;
mod conditions;
mod gone;
mod known;
mod loaded;
mod named;
mod only_types;
mod setups;
mod test_reads;
mod unfollowed;
mod updates;
mod walk;

use std::path::Path;
pub use test_reads::wrong_test_reads;

use codemap_modules::load_patterns::PatternLoads;
use codemap_modules::{Link, Modules, NamedImport, PackageDependents};
use codemap_project::config::TestReads;
use codemap_project::{DiskSpelling, paths};
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use crate::aliases::aliases_that_may_lead_to;
use crate::by_framework::offered_by_nuxt;
use crate::coverage::ResolutionCoverage;
use crate::module_objects::patterns::find_loads;
use crate::place::Place;
use crate::sql::{has_rows, is_zero, rows};
use crate::words::{by_count, count};
use crate::{Problem, glob, in_snapshot};
pub(crate) use by_path::KnownFiles;
use computed::ComputedLoads;
pub use gone::{GoneFiles, find_gone_files};
use unfollowed::Unfollowed;
use updates::Updates;
pub(crate) use updates::{OtherUsers, find_other_users};
pub use updates::{PackageUpdate, concerns_packages, package_updates_between};
pub use walk::{GoneImporters, MoreImporters, ReachedFile, importers_of, walk_with_packages};

const DEFAULT_MAX_DEPTH: u32 = 50;

/// A file with such a name is a test, whatever is in it.
const TEST_ENDINGS: [&str; 22] = [
    ".test.ts",
    ".test.tsx",
    ".spec.ts",
    ".spec.tsx",
    ".test.js",
    ".spec.js",
    ".test.jsx",
    ".spec.jsx",
    // `deno test` looks for these.
    "_test.ts",
    "_test.tsx",
    "_test.js",
    "_test.jsx",
    ".test.mts",
    ".spec.mts",
    ".test.cts",
    ".spec.cts",
    ".test.mjs",
    ".spec.mjs",
    ".test.cjs",
    ".spec.cjs",
    "_test.mts",
    "_test.mjs",
];

pub fn has_test_name(path: &str) -> bool {
    TEST_ENDINGS.iter().any(|end| path.ends_with(end))
}

/// The project whose tests are asked for.
#[derive(Clone, Copy)]
pub struct AffectedProject<'a> {
    pub root: &'a Path,
    pub modules: &'a Modules,
    pub test_reads: &'a [TestReads],
}

#[derive(Clone, Copy, Debug, Default)]
pub struct AffectedQuestion<'a> {
    /// As [`changed_paths`] gives them.
    pub changed: &'a [String],
    /// Packages from outside of the project, by name.
    pub packages: &'a [String],
    pub filter: TestFilter<'a>,
    /// Whether somebody wrote the paths, who can mistype one. Those from Git are
    /// right.
    pub are_typed: bool,
    /// The commit where the change starts, if somebody named one. Packages are
    /// compared with it.
    pub since: Option<&'a str>,
    /// How many imports to follow. The default is 50.
    pub max_depth: Option<u32>,
    /// Lists also the tests that need the change only for its types.
    pub with_types: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct TestFilter<'a> {
    /// A pattern for `GLOB` in SQLite.
    pub glob: Option<&'a str>,
    /// Leaves out files that are tests only because one is in them.
    pub is_glob_only: bool,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "AffectedAnswer")]
pub struct Affected {
    /// What the list is, in words.
    pub answer: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub actions: Vec<AffectedAction>,
    pub matches: Vec<AffectedTest>,
    pub summary: AffectedSummary,
    /// Many imports lead nowhere, so the list may be empty for that reason.
    #[serde(skip)]
    pub warning: Option<String>,
    /// What else could be missing.
    #[serde(skip)]
    pub general_warning: Option<String>,
}

#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
pub struct AffectedAction {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub description: &'static str,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct AffectedTest {
    pub test_path: String,
    /// `0` for a test that was changed itself.
    pub impact_depth: u32,
    /// The import that only says which package the test needs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_fallback: Option<String>,
    /// What is loaded for the test without an import that leads to it: a setup file
    /// or the config of the test runner, a `conftest.py`, or an `__init__.py`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded_through: Option<String>,
    /// Nothing of the change is left when the test runs.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub only_types: bool,
}

impl AffectedTest {
    const fn new(test_path: String, impact_depth: u32) -> Self {
        Self {
            test_path,
            impact_depth,
            package_fallback: None,
            loaded_through: None,
            only_types: false,
        }
    }
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct AffectedSummary {
    pub tests: usize,
    pub max_depth_reached: u32,
    /// How many tests need the change only for its types.
    #[serde(skip_serializing_if = "is_zero")]
    pub only_types: usize,
    pub terminated_by: AffectedEnd,
    pub coverage: AffectedCoverage,
    /// What a changed lock file or `package.json` brings, or who asks for the
    /// packages of the question.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub package_updates: Vec<PackageUpdate>,
    /// Changed files that aren't code whose imports codemap follows, and that no
    /// import leads to.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub unfollowed_files: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AffectedEnd {
    /// `max_depth` left files out.
    Depth,
    /// An import, a `package.json` or a lock file couldn't be read, or nobody
    /// knows what an updated package reaches.
    Unresolved,
    /// Only that nobody knows who uses the files in `unfollowed_files`.
    Unfollowed,
    Exhausted,
}

/// How much of the project the index holds.
#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
pub struct AffectedCoverage {
    /// Always `full`: a part of the project can't answer this.
    pub coverage: &'static str,
    pub indexed_files: usize,
    pub include_set_files: usize,
    pub anchor_count: usize,
}

const RUN_TESTS: AffectedAction = AffectedAction {
    kind: "run-importing-tests",
    description: "Run these test files to check the change. The list comes from imports and `testReads`, so codemap doesn't know which of them run a certain function.",
};

impl TestFilter<'_> {
    fn takes_name(&self, file: &str) -> bool {
        self.glob.map_or_else(|| has_test_name(file), |glob| glob::matches(glob, file))
    }

    /// `has_suite` tells whether there is a test in the file.
    pub fn takes(
        &self,
        file: &str,
        has_suite: impl FnOnce() -> rusqlite::Result<bool>,
    ) -> rusqlite::Result<bool> {
        if self.is_glob_only {
            return Ok(self.takes_name(file));
        }
        Ok(self.takes_name(file) || has_suite()?)
    }

    /// For a test that `testReads` names, which needs no usual name.
    fn takes_declared(&self, test: &str) -> bool {
        if self.is_glob_only {
            self.takes_name(test)
        } else {
            self.glob.is_none_or(|glob| glob::matches(glob, test))
        }
    }
}

/// Paths as someone wrote them, as paths of the project, each once.
pub fn changed_paths(root: &Path, written: impl IntoIterator<Item = String>) -> Vec<String> {
    let spelling = DiskSpelling::of(root);
    let mut found = IndexSet::new();
    for path in written {
        let path = without_dot(js::trim(&path)).trim_end_matches('/');
        let mut in_project = paths::in_project(root, path);
        let is_outside = matches!(&*in_project, "" | "..") || in_project.starts_with("../");
        if Path::new(path).has_root() && is_outside {
            path.clone_into(&mut in_project);
        } else if let Some(spelling) = &spelling {
            in_project = spelling.spell(&in_project);
        }
        let in_project = without_dot(js::trim(&in_project));
        if !in_project.is_empty() {
            found.insert(in_project.to_owned());
        }
    }
    found.into_iter().collect()
}

/// `a` for `./a` and `.//a`.
fn without_dot(path: &str) -> &str {
    let mut rest = path;
    while let Some(after) = rest.strip_prefix("./") {
        rest = after.trim_start_matches('/');
    }
    rest
}

/// The answer if nothing has changed. It needs no index.
pub fn nothing_affected(root: &Path, test_reads: &[TestReads], indexed_files: usize) -> Affected {
    let assessment = test_reads::assess(root, test_reads, &[], &TestFilter::default());
    Affected {
        answer: "No file has changed, so there is no test file to list.".to_owned(),
        actions: Vec::new(),
        matches: Vec::new(),
        warning: None,
        general_warning: (!assessment.warnings.is_empty()).then(|| assessment.warnings.join(" ")),
        summary: AffectedSummary {
            tests: 0,
            max_depth_reached: 0,
            only_types: 0,
            terminated_by: AffectedEnd::Exhausted,
            coverage: AffectedCoverage::full(indexed_files),
            package_updates: Vec::new(),
            unfollowed_files: Vec::new(),
            warnings: assessment.warnings,
        },
    }
}

impl AffectedCoverage {
    fn full(files: usize) -> Self {
        Self { coverage: "full", indexed_files: files, include_set_files: files, anchor_count: 0 }
    }
}

pub fn affected(
    db: &Connection,
    project: &AffectedProject,
    question: &AffectedQuestion,
) -> Result<Affected, Problem> {
    in_snapshot(db, || {
        let (changed, folders) = files_of(db, question.changed)?;
        let mut found = answer(db, project, &AffectedQuestion { changed: &changed, ..*question })?;
        if let Some(note) = folders {
            found.summary.warnings.push(note.clone());
            let notes = found.general_warning.into_iter().chain([note]);
            found.general_warning = Some(notes.collect::<Vec<_>>().join("\n"));
        }
        Ok(found)
    })
}

/// With the files of a folder in its place, if the index has some, and a note
/// about that.
fn files_of(
    db: &Connection,
    changed: &[String],
) -> rusqlite::Result<(Vec<String>, Option<String>)> {
    const BELOW: &str =
        "SELECT path FROM files WHERE path > ?1 || '/' AND path < ?1 || '0' ORDER BY path";
    let mut files = IndexSet::new();
    let mut folders = Vec::new();
    for path in changed {
        let below: Vec<String> = rows(db, BELOW, [path], |row| row.get(0))?;
        if below.is_empty() {
            files.insert(path.clone());
        } else {
            folders.push(format!("{} in `{path}`", count(below.len(), "file")));
            files.extend(below);
        }
    }
    let note = (!folders.is_empty()).then(|| {
        format!(
            "codemap affected: this counts {}. The index has no other files there.",
            folders.join(" and ")
        )
    });
    Ok((files.into_iter().collect(), note))
}

fn answer(
    db: &Connection,
    project: &AffectedProject,
    question: &AffectedQuestion,
) -> Result<Affected, Problem> {
    let AffectedProject { root, modules, test_reads } = *project;
    let AffectedQuestion { changed, filter, .. } = *question;
    let indexed_files = db.query_row("SELECT COUNT(*) FROM files", [], |row| row.get(0))?;
    if changed.is_empty() && question.packages.is_empty() {
        return Ok(nothing_affected(root, test_reads, indexed_files));
    }
    let max_depth = question.max_depth.unwrap_or(DEFAULT_MAX_DEPTH);
    let mut gone = find_gone_files(db, root, modules, changed)?;
    gone.add_unindexed(db, modules, changed)?;
    let updates = updates::find(db, project, question)?;
    gone.add_importers(updates.importers.clone());
    let unfollowed = Unfollowed::among(db, changed, &gone)?;
    let doubt = if question.are_typed { known::check(db, project, changed, &gone)? } else { None };
    let importers = Importers::read(db, modules, question)?;
    gone.add_importers(by_path::find_loads(db, modules, &importers.paths)?);
    let mut reach = |without: &FxHashSet<Link>| {
        Reach::of(db, project, question, &importers, &mut gone, without)
    };
    let (Reach { walk, mut tests, setup_open_ends }, only_types) = only_types::split(
        reach(&FxHashSet::default())?,
        |reached| only_types::links_among(db, modules, reached),
        reach,
    )?;
    let linked = tests.in_order();

    let reads = test_reads::assess(root, test_reads, changed, &filter);
    if max_depth > 0 {
        for test_path in reads.selected {
            tests.add(AffectedTest::new(test_path, 1));
        }
    }
    let mut matches = tests.in_order();
    let added_by_reads = matches.len() - linked.len();
    let only_types: Vec<AffectedTest> =
        only_types.into_iter().filter(|test| !tests.0.contains_key(&test.test_path)).collect();
    if question.with_types {
        matches.extend(only_types.iter().cloned());
    }
    let unfollowed = unfollowed.without_loaded(&linked);
    let is_all_unfollowed = question.packages.is_empty() && unfollowed.files.len() == changed.len();
    let coverage = if matches.is_empty() && !is_all_unfollowed {
        ResolutionCoverage::read(db, changed.first().map_or("", String::as_str))?
    } else {
        None
    };

    let reached: Vec<String> = walk.reached.keys().cloned().collect();
    let mut open_ends = open_ends(&gone.unmappable, &walk.unreadable);
    open_ends.extend(possible_loads(&walk.possible_loads));
    open_ends.extend(known_without_import(db, changed.iter().chain(&reached))?);
    open_ends.extend(open_aliases(&aliases_that_may_lead_to(db, modules, &reached)?));
    open_ends.extend(updates.open_ends.iter().cloned().chain(setup_open_ends));
    let is_unresolved = !open_ends.is_empty();
    open_ends.extend(unfollowed.reason());
    let mut general = open_ends.clone();
    if is_all_unfollowed && linked.is_empty() {
        // The answer says it.
        general.pop();
    }
    let doubt: Vec<String> = doubt.into_iter().chain(walk.computed.warning()).collect();
    general.extend(doubt.iter().cloned());
    if !reads.warnings.is_empty() {
        general.push(reads.warnings.join(" "));
    }
    let reaches_a_reader = reads.has_any && max_depth > 0;
    let summary = AffectedSummary {
        tests: matches.len(),
        only_types: only_types.len(),
        max_depth_reached: walk.deepest.max(u32::from(reaches_a_reader)),
        terminated_by: match () {
            () if walk.is_cut => AffectedEnd::Depth,
            () if is_unresolved => AffectedEnd::Unresolved,
            () if !unfollowed.files.is_empty() => AffectedEnd::Unfollowed,
            () => AffectedEnd::Exhausted,
        },
        coverage: AffectedCoverage::full(indexed_files),
        package_updates: updates.packages.clone(),
        unfollowed_files: unfollowed.files.clone(),
        warnings: open_ends.iter().cloned().chain(doubt).chain(reads.warnings).collect(),
    };
    Ok(Affected {
        answer: Description {
            changed,
            packages: question.packages,
            linked: &linked,
            added_by_reads,
            only_types: only_types.len(),
            lists_types: question.with_types,
            filter,
            cut_at: walk.is_cut.then_some(max_depth),
            unfollowed: is_all_unfollowed.then(|| unfollowed.sentence()).flatten(),
            updates: &updates,
            open_ends: &open_ends,
        }
        .to_string(),
        actions: if matches.is_empty() { Vec::new() } else { vec![RUN_TESTS] },
        matches,
        summary,
        warning: coverage.and_then(|coverage| coverage.graph_empty_warning()),
        general_warning: (!general.is_empty()).then(|| general.join("\n")),
    })
}

/// What a change concerns.
struct Reach {
    walk: Walk,
    tests: Tests,
    setup_open_ends: Vec<String>,
}

impl Reach {
    /// `without` are links that don't count.
    fn of(
        db: &Connection,
        project: &AffectedProject,
        question: &AffectedQuestion,
        importers: &Importers,
        gone: &mut GoneFiles,
        without: &FxHashSet<Link>,
    ) -> Result<Self, Problem> {
        let Importers { start, paths, .. } = importers;
        let max_depth = question.max_depth.unwrap_or(DEFAULT_MAX_DEPTH);
        let mut walk = Walk::through_all(db, importers, question, start, gone, max_depth, without)?;
        let mut tests = Tests::default();
        tests.extend(std::mem::take(&mut walk.tests));
        let of_gone = start.iter().filter_map(|file| gone.importers.get(file)).flatten();
        let from: Vec<String> = question.changed.iter().chain(of_gone).cloned().collect();
        let is_known = |file: &str| tests.0.contains_key(file);
        let is_test = |file: &str| question.filter.takes(file, || has_suite(db, file));
        let mut loaded = loaded::find_tests(db, &from, without, max_depth, &is_known, &is_test)?;
        let reached = &walk.reached;
        let setups =
            setups::find(db, project.root, paths, reached, max_depth, &is_known, &is_test)?;
        loaded.extend(setups.tests);
        tests.extend(loaded);
        Ok(Self { walk, tests, setup_open_ends: setups.open_ends })
    }
}

/// Each test once, at the step where it is nearest.
#[derive(Default)]
struct Tests(IndexMap<String, AffectedTest>);

impl Tests {
    fn extend(&mut self, tests: Vec<AffectedTest>) {
        for test in tests {
            self.add(test);
        }
    }

    fn add(&mut self, test: AffectedTest) {
        let known = self.0.get(&test.test_path);
        if known.is_none_or(|known| known.impact_depth > test.impact_depth) {
            self.0.insert(test.test_path.clone(), test);
        }
    }

    fn in_order(&self) -> Vec<AffectedTest> {
        let mut tests: Vec<_> = self.0.values().cloned().collect();
        tests.sort_by(|a, b| {
            a.impact_depth
                .cmp(&b.impact_depth)
                .then_with(|| js::compare(&a.test_path, &b.test_path))
        });
        tests
    }
}

/// All files that the change reaches, not only the tests.
#[derive(Default)]
struct Walk {
    tests: Vec<AffectedTest>,
    /// With their distance.
    reached: IndexMap<String, u32>,
    deepest: u32,
    /// There is more behind `max_depth`.
    is_cut: bool,
    /// Where such a file may be loaded, by a name that is put together.
    possible_loads: Vec<(String, Place)>,
    computed: ComputedLoads,
    unreadable: IndexSet<String>,
}

/// What each walk needs. It takes a while to read.
struct Importers<'a> {
    /// The changed files, and the packages that somebody asks about.
    start: Vec<String>,
    /// All files of the project.
    paths: Vec<String>,
    packages: PackageDependents<'a>,
    loads: PatternLoads,
}

impl<'a> Importers<'a> {
    fn read(
        db: &Connection,
        modules: &'a Modules,
        question: &AffectedQuestion,
    ) -> rusqlite::Result<Self> {
        let asked = question.packages.iter().map(|name| updates::asked_key(name));
        Ok(Self {
            start: question.changed.iter().cloned().chain(asked).collect(),
            paths: paths_of(db)?,
            packages: PackageDependents::read(modules, db)?,
            loads: PatternLoads::read(db)?,
        })
    }
}

impl Walk {
    /// Also along what is loaded without an import.
    fn through_all(
        db: &Connection,
        importers: &Importers,
        question: &AffectedQuestion,
        changed: &[String],
        gone: &mut GoneFiles,
        max_depth: u32,
        without: &FxHashSet<Link>,
    ) -> rusqlite::Result<Self> {
        let walk = Self::along(db, importers, question, changed, gone, max_depth, without)?;
        let reached = walk.reached.keys().map(String::as_str);
        let mocked = by_path::find_mocked(db, reached)?;
        if mocked.is_empty() {
            return Ok(walk);
        }
        gone.add_importers(mocked);
        Self::along(db, importers, question, changed, gone, max_depth, without)
    }

    fn along(
        db: &Connection,
        importers: &Importers,
        question: &AffectedQuestion,
        changed: &[String],
        gone: &GoneFiles,
        max_depth: u32,
        without: &FxHashSet<Link>,
    ) -> rusqlite::Result<Self> {
        let one_more = max_depth.saturating_add(1);
        let Importers { packages, loads, .. } = importers;
        let more = MoreImporters { gone: Some(&gone.importers), loads, without: Some(without) };
        let followed = importers_of(db, changed, one_more, more)?;
        let uses_packages =
            followed.keys().any(|file| !has_test_name(file) && !packages.of_file(file).is_empty());
        let reached = if uses_packages {
            walk_with_packages(db, packages, changed, one_more, more, |_| false)?
        } else {
            IndexMap::new()
        };
        let mut walk = Self::default();
        for (file, depth) in &followed {
            if *depth <= max_depth {
                walk.reached.insert(file.clone(), *depth);
                walk.visit(packages, file, *depth);
                if question.filter.takes(file, || has_suite(db, file))? && is_indexed(db, file)? {
                    let test_path = file.clone();
                    walk.tests.push(AffectedTest::new(test_path, *depth));
                }
            } else if reached.get(file).is_none_or(|found| found.depth > max_depth) {
                walk.is_cut = true;
            }
        }
        for (file, ReachedFile { depth, unfollowed_import }) in reached {
            if followed.get(&file).is_some_and(|depth| *depth <= max_depth) {
                continue;
            }
            if depth > max_depth {
                walk.is_cut = true;
                continue;
            }
            walk.reached.insert(file.clone(), depth);
            walk.visit(packages, &file, depth);
            if unfollowed_import.is_some()
                && question.filter.takes(&file, || has_suite(db, &file))?
            {
                // Only an import of a package as a whole leads here.
                walk.tests.push(AffectedTest {
                    package_fallback: unfollowed_import,
                    ..AffectedTest::new(file, depth)
                });
            }
        }
        let reached: Vec<&str> = followed.keys().map(String::as_str).collect();
        walk.possible_loads = possible_loads_of(db, loads, &reached)?;
        walk.computed = ComputedLoads::of(db, &reached)?;
        walk.possible_loads.append(&mut walk.computed.fitting);
        walk.possible_loads.retain(|(_, place)| !followed.contains_key(&place.file_path));
        Ok(walk)
    }

    fn visit(&mut self, packages: &PackageDependents, file: &str, depth: u32) {
        self.deepest = self.deepest.max(depth);
        if !has_test_name(file) {
            self.unreadable.extend(packages.unreadable_around(file));
        }
    }
}

fn paths_of(db: &Connection) -> rusqlite::Result<Vec<String>> {
    rows(db, "SELECT path FROM files ORDER BY path", [], |row| row.get(0))
}

/// Also for a file that is gone: only the index knows whether it was a test.
fn is_indexed(db: &Connection, file: &str) -> rusqlite::Result<bool> {
    has_rows(db, "SELECT 1 FROM files WHERE path = ?", [file])
}

/// `name` as the import has it: `test`, `it as check`, `* as tools`, or any name
/// for the default export.
fn takes_test_function(tool: &str, name: &str) -> bool {
    const WITH_DEFAULT: [&str; 5] = ["node:test", "ava", "tape", "tap", "uvu"];
    const OTHERS: [&str; 3] = ["vitest", "bun:test", "@jest/globals"];
    const HELPERS: [&str; 9] =
        ["after", "afterEach", "assert", "before", "beforeEach", "mock", "run", "snapshot", "exec"];
    let name = name.split(' ').next().unwrap_or(name);
    let is_test = ["test", "it", "describe", "suite", "*"].contains(&name);
    let has_default = WITH_DEFAULT.contains(&tool);
    (has_default || OTHERS.contains(&tool)) && is_test || has_default && !HELPERS.contains(&name)
}

fn has_suite(db: &Connection, file: &str) -> rusqlite::Result<bool> {
    if has_rows(db, "SELECT 1 FROM test_suites WHERE file_path = ?", [file])? {
        return Ok(true);
    }
    // Its calls can have names of their own. A file that exports something helps
    // other tests.
    let taken: Vec<(String, String)> = rows(
        db,
        "SELECT i.source, name.value FROM imports i CROSS JOIN json_each(i.specifiers) name
         WHERE i.file_path = ?1 AND NOT EXISTS (SELECT 1 FROM exports WHERE file_path = ?1)",
        [file],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(taken.iter().any(|(tool, name)| takes_test_function(tool, name)))
}

fn open_ends(unmappable: &[String], unreadable: &IndexSet<String>) -> Vec<String> {
    let mut warnings = Vec::new();
    if !unmappable.is_empty() {
        let imports = sorted(unmappable.iter());
        let more = match imports.len().saturating_sub(3) {
            0 => String::new(),
            more => format!(", and {more} more"),
        };
        let examples = imports[..imports.len().min(3)].join(", ");
        warnings.push(format!(
            "codemap affected: some imports could not be mapped to files ({examples}{more}), so this result may be incomplete."
        ));
    }
    if !unreadable.is_empty() {
        let manifests = sorted(unreadable.iter()).join(", ");
        warnings.push(format!(
            "codemap affected: {manifests} could not be read, so tests that import this package by name may be missing."
        ));
    }
    warnings
}

fn open_aliases(imports: &[NamedImport]) -> Option<String> {
    let NamedImport { file, specifier, .. } = imports.first()?;
    let lead_nowhere = match imports.len() - 1 {
        0 => "leads to no file, and may mean one".to_owned(),
        more => format!("and {} lead to no file, and may mean ones", count(more, "more import")),
    };
    Some(format!(
        "codemap affected: `{specifier}` in {file} {lead_nowhere} that this change reaches, so tests may be missing."
    ))
}

fn known_without_import<'a>(
    db: &Connection,
    files: impl Iterator<Item = &'a String>,
) -> rusqlite::Result<Option<String>> {
    let files: Vec<&str> = files.map(String::as_str).collect();
    Ok(offered_by_nuxt(db, &files)?.map(|file| {
        format!(
            "codemap affected: Nuxt gives all files what `{file}` exports, without an import, and codemap doesn't see such uses, so tests may be missing."
        )
    }))
}

/// Where one of these files may be loaded, if the code gets there with its name.
pub(crate) fn possible_loads_of(
    db: &Connection,
    loads: &PatternLoads,
    files: &[&str],
) -> rusqlite::Result<Vec<(String, Place)>> {
    let mut found = find_loads(db, files)?;
    for file in files {
        found.extend(loads.possible_of(file).map(|load| {
            let place = Place { file_path: load.file_path.clone(), line_start: load.line_start };
            ((*file).to_owned(), place)
        }));
    }
    Ok(found)
}

/// ``import(`./pages/${name}.ts`)`` can take any of these files, and so can an
/// `import.meta.glob` with a variable.
fn possible_loads(loads: &[(String, Place)]) -> Option<String> {
    let (file, _) = loads.first()?;
    Some(format!(
        "codemap affected: {} may load `{file}` or others of this change, by a name that is only known when the code runs, so tests may be missing.",
        name_places(loads)
    ))
}

/// `load.ts:1` and 2 other places
pub(crate) fn name_places(loads: &[(String, Place)]) -> String {
    let places: IndexSet<String> = loads
        .iter()
        .map(|(_, Place { file_path, line_start })| format!("`{file_path}:{line_start}`"))
        .collect();
    let more = match places.len() - 1 {
        0 => String::new(),
        others => format!(" and {}", count(others, "other place")),
    };
    format!("{}{more}", places[0])
}

fn sorted<'a>(texts: impl Iterator<Item = &'a String>) -> Vec<&'a str> {
    let mut texts: Vec<_> = texts.map(String::as_str).collect();
    texts.sort_by(|a, b| js::compare(a, b));
    texts.dedup();
    texts
}

struct Description<'a> {
    changed: &'a [String],
    packages: &'a [String],
    /// Without those that only `testReads` names.
    linked: &'a [AffectedTest],
    added_by_reads: usize,
    /// How many more need only its types.
    only_types: usize,
    lists_types: bool,
    filter: TestFilter<'a>,
    cut_at: Option<u32>,
    /// If codemap can't know who uses any of the changed files.
    unfollowed: Option<String>,
    updates: &'a Updates,
    open_ends: &'a [String],
}

impl Description<'_> {
    /// Which tests the list leaves out, and why.
    fn types_sentence(&self, has_others: bool) -> Option<String> {
        let more = if has_others { "more test file" } else { "test file" };
        (self.only_types > 0).then(|| {
            format!(
                "{} {} the change only for its types{}.",
                count(self.only_types, more),
                by_count(self.only_types, "needs", "need"),
                if self.lists_types { " (`only_types`)" } else { ", `with_types` lists them" }
            )
        })
    }
}

impl std::fmt::Display for Description<'_> {
    fn fmt(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        let changed_tests = self.linked.iter().filter(|test| test.impact_depth == 0).count();
        let reached = self.linked.len() - changed_tests;
        let loaded: Vec<&str> =
            self.linked.iter().filter_map(|test| test.loaded_through.as_deref()).collect();
        let by_package = self.linked.iter().filter(|test| test.package_fallback.is_some()).count();
        let updates = self.updates;
        let what = match self.changed {
            [] => match self.packages {
                // Then the sentence before names who needs it.
                [_] if !updates.said.is_empty() => {
                    by_count(updates.names().len(), "it", "one of them").to_owned()
                }
                [one] => format!("`{one}`"),
                many => format!("one of the {} packages", many.len()),
            },
            _ if updates.is_all && !updates.packages.is_empty() => {
                by_count(updates.names().len(), "it", "one of them").to_owned()
            }
            [_] if !updates.packages.is_empty() => "the changed file or the package".to_owned(),
            many if !updates.packages.is_empty() => {
                format!("one of the {} changed files or of the packages", many.len())
            }
            [one] => format!("`{one}`"),
            many => format!("one of the {} changed files", many.len()),
        };
        let mut sentences = updates.said.clone();
        // Then "no test file imports it" would look like an answer.
        if updates.is_all && updates.packages.is_empty() && self.linked.is_empty() {
            if self.added_by_reads > 0 {
                let tests = count(self.added_by_reads, "test file");
                sentences.push(format!("The setting `testReads` adds {tests}."));
            }
            return formatter.write_str(&sentences.join(" "));
        }
        if changed_tests > 0 {
            let are = by_count(changed_tests, "is a test file itself", "are test files themselves");
            sentences.push(format!("{} {are}.", count(changed_tests, "changed file")));
        }
        if let Some(sentence) = self.unfollowed.as_ref().filter(|_| reached == 0) {
            sentences.push(sentence.clone());
            if self.added_by_reads > 0 {
                let tests = count(self.added_by_reads, "test file");
                sentences.push(format!("The setting `testReads` adds {tests}."));
            }
            return formatter.write_str(&sentences.join(" "));
        }
        let importing = reached - loaded.len();
        let test_file = if changed_tests > 0 { "other test file" } else { "test file" };
        let counted = self.filter.glob.map_or_else(String::new, |glob| {
            let or =
                if self.filter.is_glob_only { "" } else { " or in which codemap finds a test" };
            format!("Counting only files that match `{glob}`{or}, ")
        });
        let (amount, import) = match importing {
            0 if counted.is_empty() => (format!("No {test_file}"), "imports"),
            0 => (format!("no {test_file}"), "imports"),
            1 => (count(1, test_file), "imports"),
            many => (count(many, test_file), "import"),
        };
        // An import of a type loads nothing.
        let import =
            if self.only_types > 0 { import.replace("import", "load") } else { import.to_owned() };
        sentences.push(match self.open_ends {
            // Without the reason, "no test" would look like an answer.
            [reason, ..] if importing == 0 => {
                let codemap = if counted.is_empty() { "Codemap" } else { "codemap" };
                let reason = reason.strip_prefix("codemap affected: ").unwrap_or(reason);
                format!(
                    "{counted}{codemap} knows of no {test_file} that imports {what}, directly or through other files, but there may be one: {reason}"
                )
            }
            _ => format!("{counted}{amount} {import} {what}, directly or through other files."),
        });
        sentences.extend(self.types_sentence(importing > 0));
        if by_package > 0 {
            sentences.push(format!(
                "For {by_package} of them codemap only knows the package that they import (`package_fallback`)."
            ));
        }
        if !loaded.is_empty() {
            sentences.push(loaded_sentence(&loaded));
        }
        if self.added_by_reads > 0 {
            let tests = count(self.added_by_reads, "test file");
            sentences.push(format!("The setting `testReads` adds {tests}."));
        }
        if let Some(depth) = self.cut_at {
            sentences
                .push(format!("The search stopped at `max_depth` {depth}, so there may be more."));
        }
        if reached > 0 {
            let which = by_count(reached, "whether it runs", "which of them run");
            sentences.push(format!(
                "codemap doesn't know {which} a certain function. `impact <function>` lists the callers of one."
            ));
        }
        formatter.write_str(&sentences.join(" "))
    }
}

/// `through` has the file for each of the tests.
fn loaded_sentence(through: &[&str]) -> String {
    let mut files = through.to_vec();
    files.sort_unstable();
    files.dedup();
    let file = match files[..] {
        [one] => format!("`{one}`"),
        [one, two] => format!("`{one}` or `{two}`"),
        _ => format!("`{}` or one of {} other files", files[0], files.len() - 1),
    };
    let who: IndexSet<&str> = files
        .iter()
        .map(|file| match file.rsplit('/').next() {
            Some("conftest.py") => "pytest",
            Some("__init__.py") => "Python",
            _ => "the test runner",
        })
        .collect();
    let who = who.into_iter().collect::<Vec<_>>().join(" or ");
    let more = count(through.len(), "more test file");
    let need = by_count(through.len(), "needs", "need");
    format!(
        "{more} {need} {file}, which {who} loads without an import in the test (`loaded_through`)."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dot_at_the_start_says_nothing() {
        for (path, plain) in [("./a", "a"), (".//a", "a"), ("././a", "a"), (".a", ".a"), ("a", "a")]
        {
            assert_eq!(without_dot(path), plain);
        }
    }

    #[test]
    fn a_filter_takes_names_or_tests() {
        let has_suite = || Ok(true);
        let filter = TestFilter::default();
        assert!(filter.takes("a.test.ts", || Ok(false)).unwrap());
        assert!(filter.takes("a.test.mts", || Ok(false)).unwrap());
        assert!(!filter.takes("a.ts", || Ok(false)).unwrap());
        assert!(filter.takes("a.ts", has_suite).unwrap());
        let filter = TestFilter { glob: None, is_glob_only: true };
        assert!(filter.takes("a.test.mts", has_suite).unwrap());
        assert!(!filter.takes("a.ts", has_suite).unwrap());
    }
}
