//! Which test files a change concerns, by what they import.

mod computed;
mod gone;
mod known;
mod loaded;
mod test_reads;
mod updates;
mod walk;

use std::path::Path;
pub use test_reads::wrong_test_reads;

use codemap_db::unfollowed::FileCounts;
use codemap_modules::load_patterns::PatternLoads;
use codemap_modules::{Modules, NamedImport, PackageDependents};
use codemap_project::config::TestReads;
use codemap_project::{DiskSpelling, paths};
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use schemars::JsonSchema;
use serde::Serialize;

use crate::aliases::aliases_that_may_lead_to;
use crate::coverage::ResolutionCoverage;
use crate::module_objects::patterns::find_loads;
use crate::place::Place;
use crate::sql::has_rows;
use crate::words::{by_count, count};
use crate::{Problem, glob, in_snapshot};
use computed::ComputedLoads;
pub use gone::{GoneFiles, find_gone_files};
use updates::Updates;
pub use updates::{PackageUpdate, concerns_packages};
pub use walk::{GoneImporters, MoreImporters, ReachedFile, importers_of, walk_with_packages};

const DEFAULT_MAX_DEPTH: u32 = 50;

/// These alone are tests with `test_glob_only`.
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
    /// The `conftest.py` or `__init__.py` on the way that pytest or Python loads by
    /// itself. No import leads to the test.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loaded_through: Option<String>,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct AffectedSummary {
    pub tests: usize,
    pub max_depth_reached: u32,
    pub terminated_by: AffectedEnd,
    pub coverage: AffectedCoverage,
    /// What a changed lock file or `package.json` brings, or who asks for the
    /// packages of the question.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub package_updates: Vec<PackageUpdate>,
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
        let is_named = match self.glob {
            Some(glob) => glob::matches(glob, file),
            // The endings with `c` and `m` count only with `test_glob_only`.
            None => TEST_ENDINGS[..12].iter().any(|end| file.ends_with(end)),
        };
        Ok(is_named || has_suite()?)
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
            terminated_by: AffectedEnd::Exhausted,
            coverage: AffectedCoverage::full(indexed_files),
            package_updates: Vec::new(),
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
    in_snapshot(db, || answer(db, project, question))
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
    let unfollowed = FileCounts::unfollowed_among(db, changed.iter().map(String::as_str))?;
    let mut gone = find_gone_files(db, root, modules, changed)?;
    gone.add_unindexed(db, modules, changed)?;
    let updates = updates::find(db, project, question)?;
    for (path, files) in &updates.importers {
        gone.importers.entry(path.clone()).or_default().extend(files.iter().cloned());
    }
    let doubt = if question.are_typed { known::check(db, project, changed, &gone)? } else { None };
    let mut tests = Tests::default();
    let asked = question.packages.iter().map(|name| updates::asked_key(name));
    let start: Vec<String> = changed.iter().cloned().chain(asked).collect();
    let walk = Walk::along(db, project, question, &start, &gone, max_depth)?;
    for test in walk.tests {
        tests.add(test);
    }
    let importers = gone.importers.values().flatten();
    let from: Vec<String> = changed.iter().chain(importers).cloned().collect();
    let is_known = |file: &str| tests.0.contains_key(file);
    let is_test = |file: &str| filter.takes(file, || has_suite(db, file));
    for test in loaded::find_tests(db, &from, max_depth, &is_known, &is_test)? {
        tests.add(test);
    }
    let linked = tests.in_order();

    let reads = test_reads::assess(root, test_reads, changed, &filter);
    if max_depth > 0 {
        for test_path in reads.selected {
            tests.add(AffectedTest {
                test_path,
                impact_depth: 1,
                package_fallback: None,
                loaded_through: None,
            });
        }
    }
    let matches = tests.in_order();
    let is_all_unfollowed = unfollowed.as_ref().is_some_and(|unfollowed| {
        question.packages.is_empty() && unfollowed.files() == changed.len()
    });
    let coverage = if matches.is_empty() && !is_all_unfollowed {
        ResolutionCoverage::read(db, changed.first().map_or("", String::as_str))?
    } else {
        None
    };

    let mut open_ends = open_ends(&gone.unmappable, &walk.unreadable);
    open_ends.extend(possible_loads(&walk.possible_loads));
    open_ends.extend(open_aliases(&aliases_that_may_lead_to(db, modules, &walk.files)?));
    open_ends.extend(updates.open_ends.iter().cloned());
    open_ends.extend(unfollowed.as_ref().map(|files| {
        format!(
            "codemap affected: nothing follows the imports in {files} of this change yet, so tests that concern {} may be missing.",
            by_count(files.files(), "it", "them")
        )
    }));
    let mut general = open_ends.clone();
    let doubt: Vec<String> = doubt.into_iter().chain(walk.computed.warning()).collect();
    general.extend(doubt.iter().cloned());
    if !reads.warnings.is_empty() {
        general.push(reads.warnings.join(" "));
    }
    let reaches_a_reader = reads.has_any && max_depth > 0;
    let summary = AffectedSummary {
        tests: matches.len(),
        max_depth_reached: walk.deepest.max(u32::from(reaches_a_reader)),
        terminated_by: if walk.is_cut {
            AffectedEnd::Depth
        } else if open_ends.is_empty() {
            AffectedEnd::Exhausted
        } else {
            AffectedEnd::Unresolved
        },
        coverage: AffectedCoverage::full(indexed_files),
        package_updates: updates.packages.clone(),
        warnings: open_ends.into_iter().chain(doubt).chain(reads.warnings).collect(),
    };
    Ok(Affected {
        answer: Description {
            changed,
            packages: question.packages,
            linked: &linked,
            added_by_reads: matches.len() - linked.len(),
            filter,
            cut_at: walk.is_cut.then_some(max_depth),
            unfollowed: if is_all_unfollowed { unfollowed } else { None },
            updates: &updates,
        }
        .to_string(),
        actions: if matches.is_empty() { Vec::new() } else { vec![RUN_TESTS] },
        matches,
        summary,
        warning: coverage.and_then(|coverage| coverage.graph_empty_warning()),
        general_warning: (!general.is_empty()).then(|| general.join("\n")),
    })
}

/// Each test once, at the step where it is nearest.
#[derive(Default)]
struct Tests(IndexMap<String, AffectedTest>);

impl Tests {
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
    deepest: u32,
    /// There is more behind `max_depth`.
    is_cut: bool,
    /// Where such a file may be loaded, by a name that is put together.
    possible_loads: Vec<(String, Place)>,
    computed: ComputedLoads,
    unreadable: IndexSet<String>,
    files: Vec<String>,
}

impl Walk {
    fn along(
        db: &Connection,
        project: &AffectedProject,
        question: &AffectedQuestion,
        changed: &[String],
        gone: &GoneFiles,
        max_depth: u32,
    ) -> rusqlite::Result<Self> {
        let one_more = max_depth.saturating_add(1);
        let loads = PatternLoads::read(db)?;
        let more = MoreImporters { gone: Some(&gone.importers), loads: &loads };
        let followed = importers_of(db, changed, one_more, more)?;
        let packages = PackageDependents::read(project.modules, db)?;
        let uses_packages =
            followed.keys().any(|file| !has_test_name(file) && !packages.of_file(file).is_empty());
        let reached = if uses_packages {
            walk_with_packages(db, &packages, changed, one_more, more, |_| false)?
        } else {
            IndexMap::new()
        };
        let mut walk = Self::default();
        for (file, depth) in &followed {
            if *depth <= max_depth {
                walk.visit(&packages, file, *depth);
                if question.filter.takes(file, || has_suite(db, file))? && is_indexed(db, file)? {
                    let test_path = file.clone();
                    walk.tests.push(AffectedTest {
                        test_path,
                        impact_depth: *depth,
                        package_fallback: None,
                        loaded_through: None,
                    });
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
            walk.visit(&packages, &file, depth);
            if unfollowed_import.is_some()
                && question.filter.takes(&file, || has_suite(db, &file))?
            {
                // Only an import of a package as a whole leads here.
                walk.tests.push(AffectedTest {
                    test_path: file,
                    impact_depth: depth,
                    package_fallback: unfollowed_import,
                    loaded_through: None,
                });
            }
        }
        let reached: Vec<&str> = followed.keys().map(String::as_str).collect();
        walk.possible_loads = possible_loads_of(db, &loads, &reached)?;
        walk.computed = ComputedLoads::of(db, &reached)?;
        walk.possible_loads.append(&mut walk.computed.fitting);
        walk.possible_loads.retain(|(_, place)| !followed.contains_key(&place.file_path));
        Ok(walk)
    }

    fn visit(&mut self, packages: &PackageDependents, file: &str, depth: u32) {
        self.deepest = self.deepest.max(depth);
        self.files.push(file.to_owned());
        if !has_test_name(file) {
            self.unreadable.extend(packages.unreadable_around(file));
        }
    }
}

/// Also for a file that is gone: only the index knows whether it was a test.
fn is_indexed(db: &Connection, file: &str) -> rusqlite::Result<bool> {
    has_rows(db, "SELECT 1 FROM files WHERE path = ?", [file])
}

fn has_suite(db: &Connection, file: &str) -> rusqlite::Result<bool> {
    has_rows(db, "SELECT 1 FROM test_suites WHERE file_path = ?", [file])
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
    filter: TestFilter<'a>,
    cut_at: Option<u32>,
    /// If the change is only about them.
    unfollowed: Option<FileCounts>,
    updates: &'a Updates,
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
        if let Some(files) = &self.unfollowed {
            sentences.push(format!(
                "Codemap can't tell which tests concern the change in {files}, because it doesn't follow {} imports yet.",
                by_count(files.files(), "its", "their")
            ));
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
        sentences
            .push(format!("{counted}{amount} {import} {what}, directly or through other files."));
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
    let is_settings = |file: &&str| file.rsplit('/').next() == Some("conftest.py");
    let who = match (files.iter().any(is_settings), files.iter().all(is_settings)) {
        (_, true) => "pytest",
        (true, false) => "pytest or Python",
        (false, _) => "Python",
    };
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
        assert!(!filter.takes("a.test.mts", || Ok(false)).unwrap());
        assert!(filter.takes("a.ts", has_suite).unwrap());
        let filter = TestFilter { glob: None, is_glob_only: true };
        assert!(filter.takes("a.test.mts", has_suite).unwrap());
        assert!(!filter.takes("a.ts", has_suite).unwrap());
    }
}
