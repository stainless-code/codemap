use rusqlite::{Connection, OptionalExtension, Statement};
use rustc_hash::FxHashMap;

use crate::index::Index;
use crate::sql::Columns;
use crate::texts::{File, Name, Texts};

/// Whether a name belongs to a library, because the file imports it from there
/// or has it from `require`.
pub(super) struct Libraries<'a> {
    index: &'a Index,
    is_library: &'a mut dyn FnMut(&str, &str) -> bool,
    any_require: Statement<'a>,
    requires: Statement<'a>,
    known: FxHashMap<(File, Name, Option<i64>), bool>,
    /// By the module that a file imports.
    modules: FxHashMap<(File, Name), bool>,
    has_require: FxHashMap<File, bool>,
}

const ANY_REQUIRE: &str = "SELECT 1 FROM imports WHERE file_path = ? AND kind = 'require' LIMIT 1";

const REQUIRES: &str = "
    SELECT i.file_path, i.source, i.resolved_path
    FROM symbols s
    JOIN imports i ON i.file_path = s.file_path AND i.kind = 'require'
      AND (i.line_number BETWEEN s.line_start AND s.line_end
        -- The row of a destructured name covers only the line of the name.
        OR i.line_number > s.line_end AND s.signature NOT LIKE s.kind || ' %'
          AND EXISTS (SELECT 1 FROM json_each(i.specifiers) j WHERE j.value = s.name)
          AND NOT EXISTS (
            SELECT 1 FROM symbols o
            WHERE o.file_path = s.file_path AND o.name = s.name AND o.id != s.id
              AND o.line_start BETWEEN s.line_end AND i.line_number))
    WHERE s.id = ? AND s.kind IN ('const', 'let', 'var')";

impl<'a> Libraries<'a> {
    pub(super) fn new(
        db: &'a Connection,
        index: &'a Index,
        is_library: &'a mut dyn FnMut(&str, &str) -> bool,
    ) -> rusqlite::Result<Self> {
        Ok(Self {
            index,
            is_library,
            any_require: db.prepare(ANY_REQUIRE)?,
            requires: db.prepare(REQUIRES)?,
            known: FxHashMap::default(),
            modules: FxHashMap::default(),
            has_require: FxHashMap::default(),
        })
    }

    /// `symbol` is the declaration that the name leads to, with its file.
    pub(super) fn has(
        &mut self,
        file: File,
        name: Name,
        symbol: Option<(i64, File)>,
        texts: &Texts,
    ) -> rusqlite::Result<bool> {
        if symbol.is_some() && !self.has_require(file, texts)? {
            return Ok(false);
        }
        let key = (file, name, symbol.map(|(id, _)| id));
        if let Some(&known) = self.known.get(&key) {
            return Ok(known);
        }
        let found = match symbol {
            None => self.is_imported(file, name, texts),
            Some((id, declared_in)) => declared_in == file && self.is_required(id)?,
        };
        self.known.insert(key, found);
        Ok(found)
    }

    fn has_require(&mut self, file: File, texts: &Texts) -> rusqlite::Result<bool> {
        if let Some(&known) = self.has_require.get(&file) {
            return Ok(known);
        }
        let found = self.any_require.exists([texts.path(file)])?;
        self.has_require.insert(file, found);
        Ok(found)
    }

    fn is_imported(&mut self, file: File, name: Name, texts: &Texts) -> bool {
        self.index.imports.named(file, name).is_some_and(|import| {
            let source = texts.name_text(import.source);
            let target = import.linked_target();
            self.leads_to_library(texts.path(file), source, target.map(|file| texts.path(file)))
        })
    }

    fn is_required(&mut self, id: i64) -> rusqlite::Result<bool> {
        let mut rows = self.requires.query([id])?;
        let mut found = false;
        while let Some(row) = rows.next()? {
            found = match row.optional_text(2)? {
                Some(target) => is_in_dependency(target),
                None => (self.is_library)(row.text(0)?, row.text(1)?),
            };
            if !found {
                break;
            }
        }
        Ok(found)
    }

    /// Whether an import that leads to no file belongs to a library.
    pub(super) fn has_module(&mut self, file: File, source: Name, texts: &Texts) -> bool {
        let is_library = &mut self.is_library;
        let ask = || is_library(texts.path(file), texts.name_text(source));
        *self.modules.entry((file, source)).or_insert_with(ask)
    }

    fn leads_to_library(&mut self, file: &str, source: &str, target: Option<&str>) -> bool {
        target.map_or_else(|| (self.is_library)(file, source), is_in_dependency)
    }
}

fn is_in_dependency(path: &str) -> bool {
    path.starts_with("node_modules/") || path.contains("/node_modules/")
}

/// Names such as `it` and `expect`, which a test file uses without an import.
pub(super) struct TestGlobals<'a> {
    names: Vec<Name>,
    is_test_file: Statement<'a>,
    known: FxHashMap<File, bool>,
}

/// `TEST_GLOBALS` in `src/extractors/tests.ts`.
const TEST_GLOBALS: [&str; 18] = [
    "describe",
    "it",
    "test",
    "suite",
    "context",
    "xit",
    "xtest",
    "xdescribe",
    "fdescribe",
    "fit",
    "before",
    "after",
    "beforeAll",
    "afterAll",
    "beforeEach",
    "afterEach",
    "expect",
    "bench",
];

/// The ones that the project declares itself, for all its files.
const DECLARED: &str = r#"
    SELECT DISTINCT s.name
    FROM json_each(?) wanted
    CROSS JOIN symbols s ON s.name = wanted.value
    WHERE s.scope_local_id = 0 AND s.is_exported = 0
      AND s.file_path NOT IN (SELECT path FROM structure_only_files)
      AND s.kind IN ('function', 'class', 'const', 'let', 'var')
      AND (s.signature LIKE 'global %' OR s.kind = 'var'
        OR s.file_path GLOB '*.d.*ts'
        OR NOT EXISTS (SELECT 1 FROM imports i WHERE i.file_path = s.file_path)
          AND NOT EXISTS (SELECT 1 FROM exports e WHERE e.file_path = s.file_path)
          AND NOT EXISTS (
            SELECT 1 FROM "references" r
            WHERE r.file_path = s.file_path
              AND r.name IN ('module', 'exports') AND r.kind = 'value'))
    ORDER BY s.name"#;

/// An update compares it, because a new declaration changes calls everywhere.
const DECLARED_KEY: &str = "declared_test_globals";

fn declared_test_globals(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let wanted = serde_json::Value::from(TEST_GLOBALS.to_vec()).to_string();
    db.prepare_cached(DECLARED)?.query_map([wanted], |row| row.get(0))?.collect()
}

/// Whether all calls have to be followed again.
pub(crate) fn have_test_globals_changed(db: &Connection) -> rusqlite::Result<bool> {
    let declared = serde_json::Value::from(declared_test_globals(db)?).to_string();
    let stored: Option<String> = db
        .prepare_cached("SELECT value FROM meta WHERE key = ?")?
        .query_row([DECLARED_KEY], |row| row.get(0))
        .optional()?;
    Ok(stored != Some(declared))
}

impl<'a> TestGlobals<'a> {
    pub(super) fn load(db: &'a Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        let declared = declared_test_globals(db)?;
        let names = TEST_GLOBALS
            .iter()
            .filter(|&&name| !declared.iter().any(|other| other == name))
            .map(|name| texts.name(name))
            .collect();
        db.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
            (DECLARED_KEY, serde_json::Value::from(declared).to_string()),
        )?;
        Ok(Self {
            names,
            is_test_file: db.prepare("SELECT 1 FROM test_files WHERE path = ?")?,
            known: FxHashMap::default(),
        })
    }

    pub(super) fn has(&mut self, file: File, name: Name, texts: &Texts) -> rusqlite::Result<bool> {
        if !self.names.contains(&name) {
            return Ok(false);
        }
        if let Some(&known) = self.known.get(&file) {
            return Ok(known);
        }
        let found = self.is_test_file.exists([texts.path(file)])?;
        self.known.insert(file, found);
        Ok(found)
    }
}
