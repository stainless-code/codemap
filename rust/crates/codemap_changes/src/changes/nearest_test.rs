//! The test file that needs the fewest imports to reach a file.

use codemap_db::rusqlite::{self, Connection, OptionalExtension};
use codemap_text::js;
use indexmap::IndexSet;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::sql::{list, rows};

const MAX_IMPORTS: usize = 50;

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct NearestTest {
    pub file_path: String,
    pub imports: usize,
    /// The change touches this test, so it goes before a nearer one.
    pub in_change: bool,
}

/// Which test comes next to code that no test uses.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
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

impl Serialize for Nearest {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Unasked | Self::None => serializer.serialize_none(),
            Self::Test(test) => test.serialize(serializer),
        }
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
}

impl<'a> NearestTests<'a> {
    pub(crate) fn new(db: &'a Connection, changed: &IndexSet<String>) -> rusqlite::Result<Self> {
        let mut tests = Self { db, known: FxHashMap::default() };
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
        for imports in 0..=MAX_IMPORTS {
            next.retain(|(path, _)| !self.known.contains_key(path));
            if next.is_empty() {
                break;
            }
            for (path, test) in &next {
                let nearest = NearestTest { file_path: test.clone(), imports, in_change: true };
                self.known.insert(path.clone(), Some(nearest));
            }
            next = rows(
                self.db,
                "SELECT d.to_path, MIN(reached.value ->> 1)
                 FROM json_each(?) reached
                 CROSS JOIN dependencies d ON d.from_path = reached.value ->> 0
                 GROUP BY d.to_path",
                [list(&next)],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
        }
        Ok(())
    }

    pub(crate) fn of(&mut self, path: &str) -> rusqlite::Result<Option<NearestTest>> {
        if let Some(known) = self.known.get(path) {
            return Ok(known.clone());
        }
        let nearest = self.walk_to(path)?;
        self.known.insert(path.to_owned(), nearest.clone());
        Ok(nearest)
    }

    /// From the file to those that import it, and so on, up to the first test.
    fn walk_to(&self, path: &str) -> rusqlite::Result<Option<NearestTest>> {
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
                seen.extend(found);
            }
            if from == seen.len() {
                break;
            }
        }
        Ok(None)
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
