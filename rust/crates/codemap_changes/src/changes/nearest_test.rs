//! The test file that needs the fewest imports to reach a file.

use std::cell::{Cell, OnceCell};

use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_impact::{MoreImporters, walk_with_packages};
use codemap_modules::load_patterns::PatternLoads;
use codemap_modules::{Modules, PackageDependents};
use codemap_project::Config;
use codemap_text::js;
use indexmap::IndexSet;
use rustc_hash::FxHashMap;
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};

use crate::sql::{list, rows};

const MAX_IMPORTS: u32 = 50;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
pub struct NearestTest {
    pub file_path: String,
    pub imports: u32,
    /// The change touches this test, so it goes before a nearer one.
    pub in_change: bool,
}

/// Which test comes next to code that no test uses.
#[derive(Clone, Debug, Default, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(untagged)]
#[schemars(with = "Option<NearestTest>")]
pub enum Nearest {
    /// A test uses it, or it is a type.
    #[default]
    Unasked,
    /// No test reaches its file. `null` as JSON.
    None,
    Test(NearestTest),
}

impl Nearest {
    pub(crate) fn is_unasked(&self) -> bool {
        *self == Self::Unasked
    }
}

impl<'de> Deserialize<'de> for Nearest {
    fn deserialize<D: Deserializer<'de>>(value: D) -> Result<Self, D::Error> {
        Ok(Option::deserialize(value)?.map_or(Self::None, Self::Test))
    }
}

pub(crate) struct NearestTests<'a> {
    db: &'a Connection,
    known: FxHashMap<String, Option<NearestTest>>,
    packages: Packages<'a>,
    loads: OnceCell<PatternLoads>,
}

/// Those who import the packages of the project. Read when it is needed,
/// because most files have a test in reach.
pub(crate) struct Packages<'a> {
    config: &'a Config,
    modules: &'a OnceCell<Modules>,
    dependents: OnceCell<PackageDependents<'a>>,
}

impl<'a> Packages<'a> {
    pub(crate) fn new(config: &'a Config, modules: &'a OnceCell<Modules>) -> Self {
        Self { config, modules, dependents: OnceCell::new() }
    }

    fn dependents(&self, db: &Connection) -> rusqlite::Result<&PackageDependents<'a>> {
        if let Some(known) = self.dependents.get() {
            return Ok(known);
        }
        let modules = self.modules.get_or_init(|| codemap_index::modules(self.config));
        let read = PackageDependents::read(modules, db)?;
        Ok(self.dependents.get_or_init(|| read))
    }
}

impl<'a> NearestTests<'a> {
    pub(crate) fn new(
        db: &'a Connection,
        packages: Packages<'a>,
        changed: &IndexSet<String>,
    ) -> rusqlite::Result<Self> {
        let mut tests = Self { db, known: FxHashMap::default(), packages, loads: OnceCell::new() };
        let mut changed_tests: Vec<(String, String)> = Vec::new();
        for path in changed {
            let is_indexed =
                db.prepare_cached("SELECT 1 FROM files WHERE path = ?")?.exists([path])?;
            if is_indexed && tests.is_test(path)? {
                changed_tests.push((path.clone(), path.clone()));
            }
        }
        tests.reach_from(changed_tests)?;
        Ok(tests)
    }

    /// Every file that these tests reach.
    fn reach_from(&mut self, mut next: Vec<(String, String)>) -> rusqlite::Result<()> {
        let loads = PatternLoads::read(self.db)?;
        let all: Vec<String> = if loads.is_empty() {
            Vec::new()
        } else {
            rows(self.db, "SELECT path FROM files", [], |row| row.get(0))?
        };
        for imports in 0..=MAX_IMPORTS {
            next.retain(|(path, _)| !self.known.contains_key(path));
            if next.is_empty() {
                break;
            }
            for (path, test) in &next {
                let nearest = NearestTest { file_path: test.clone(), imports, in_change: true };
                self.known.insert(path.clone(), Some(nearest));
            }
            let by_pattern: Vec<(String, String)> = next
                .iter()
                .flat_map(|(path, test)| {
                    loads.loaded_by(path, &all).map(|loaded| (loaded.to_owned(), test.clone()))
                })
                .collect();
            next = rows(
                self.db,
                "SELECT d.to_path, MIN(reached.value ->> 1)
                 FROM json_each(?) reached
                 CROSS JOIN dependencies d ON d.from_path = reached.value ->> 0
                 GROUP BY d.to_path",
                [list(&next)],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            next.extend(by_pattern);
        }
        Ok(())
    }

    pub(crate) fn of(&mut self, path: &str) -> rusqlite::Result<Option<NearestTest>> {
        if let Some(known) = self.known.get(path) {
            return Ok(known.clone());
        }
        let nearest = match self.walk_to(path)? {
            Some(nearest) => Some(nearest),
            None => self.walk_through_packages(path)?,
        };
        self.known.insert(path.to_owned(), nearest.clone());
        Ok(nearest)
    }

    /// From the file to those that import it, and so on, up to the first test.
    fn walk_to(&self, path: &str) -> rusqlite::Result<Option<NearestTest>> {
        let loads = self.loads()?;
        let mut seen = IndexSet::from([path.to_owned()]);
        let mut from = 0;
        for imports in 0..=MAX_IMPORTS {
            let reached = from..seen.len();
            from = reached.end;
            let mut tests = Vec::new();
            for at in reached.clone() {
                let file = &seen[at];
                if self.is_test(file)? {
                    tests.push(file.clone());
                }
            }
            if let Some(file_path) = tests.into_iter().min_by(|a, b| js::compare(a, b)) {
                return Ok(Some(NearestTest { file_path, imports, in_change: false }));
            }
            let mut importers =
                self.db.prepare_cached("SELECT from_path FROM dependencies WHERE to_path = ?")?;
            for at in reached {
                let file = &seen[at];
                let found: Vec<String> =
                    importers.query_map([file], |row| row.get(0))?.collect::<Result<_, _>>()?;
                let by_pattern: Vec<String> = loads.importers_of(file).map(str::to_owned).collect();
                seen.extend(found.into_iter().chain(by_pattern));
            }
            if from == seen.len() {
                break;
            }
        }
        Ok(None)
    }

    /// Also from a package to those that import it without leading to a file.
    fn walk_through_packages(&self, path: &str) -> rusqlite::Result<Option<NearestTest>> {
        let packages = self.packages.dependents(self.db)?;
        let problem = Cell::new(None);
        let is_test = |file: &str| {
            self.is_test(file).unwrap_or_else(|error| {
                problem.set(Some(error));
                true
            })
        };
        let start = [path.to_owned()];
        let more = MoreImporters { gone: None, loads: self.loads()? };
        let reached = walk_with_packages(self.db, packages, &start, MAX_IMPORTS, more, is_test)?;
        let mut nearest: Option<NearestTest> = None;
        for (file_path, reached) in reached {
            let is_first = nearest
                .as_ref()
                .is_none_or(|known| js::compare(&file_path, &known.file_path).is_lt());
            if is_first && self.is_test(&file_path)? {
                let imports = reached.depth;
                nearest = Some(NearestTest { file_path, imports, in_change: false });
            }
        }
        problem.take().map_or(Ok(nearest), Err)
    }

    fn loads(&self) -> rusqlite::Result<&PatternLoads> {
        if let Some(loads) = self.loads.get() {
            return Ok(loads);
        }
        let loads = PatternLoads::read(self.db)?;
        Ok(self.loads.get_or_init(|| loads))
    }

    fn is_test(&self, path: &str) -> rusqlite::Result<bool> {
        if is_test_by_name(path) {
            return Ok(true);
        }
        let found: Option<i64> = self
            .db
            .prepare_cached("SELECT 1 FROM test_suites WHERE file_path = ?")?
            .query_row([path], |row| row.get(0))
            .optional()?;
        Ok(found.is_some())
    }
}

/// `a.test.ts`, `a.spec.jsx`
pub(crate) fn is_test_by_name(path: &str) -> bool {
    const ENDINGS: [&str; 8] = [
        ".test.ts",
        ".test.tsx",
        ".test.js",
        ".test.jsx",
        ".spec.ts",
        ".spec.tsx",
        ".spec.js",
        ".spec.jsx",
    ];
    ENDINGS.iter().any(|ending| path.ends_with(ending))
}
