//! A fixture of pytest. A test asks for it with a parameter of this name, or with a text
//! in `usefixtures("db")` and `getfixturevalue("db")`. The index knows which test gets
//! which fixture.

use std::collections::BTreeMap;

use codemap_modules::paths::{folder_of, name_of};
use rusqlite::params;

use super::mentions::HAS_NAME;
use super::{File, PythonRename, Symbol};
use crate::Place;

/// Where the files ask for the fixture, in bytes.
pub(super) type Asks = BTreeMap<String, Vec<usize>>;

impl PythonRename<'_> {
    pub(super) fn asks_for(&self, symbol: &Symbol, files: &[File]) -> Result<Asks, String> {
        let old_name = &*self.rename.old_name;
        self.check_new_fixture()?;
        self.check_is_alone(symbol)?;
        if self.has_other_name(symbol, files) {
            return Err(format!(
                "{}:{} is a fixture of pytest with another name for tests, which codemap doesn't change.",
                symbol.file, symbol.line
            ));
        }
        let rows: Vec<(String, u32, u32)> = self.ask.list(
            "SELECT c.file_path, c.line_start, c.column_start
             FROM symbols s JOIN calls c ON c.callee_symbol_id = s.id
             WHERE c.provenance = 'fixture' AND s.file_path = ?1 AND s.name = ?2
               AND s.name_line = ?3 ORDER BY 1, 2, 3",
            params![symbol.file, old_name, symbol.line],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        );
        let mut asks = Asks::new();
        for (path, line, column) in rows {
            let file = files.iter().find(|file| file.path == path);
            let at = file.and_then(|file| {
                let at = file.lines.offset(&file.text, line, column)? as usize;
                file.text[at..].starts_with(old_name).then_some(at)
            });
            let Some(at) = at else {
                return Err(format!(
                    "{path}:{line} asks for the fixture, and codemap can't read the name there."
                ));
            };
            asks.entry(path).or_default().push(at);
        }
        Ok(asks)
    }

    /// Tests that get a fixture of this name from nowhere in the project. It can be one of
    /// an installed plugin.
    pub(super) fn open_asks(&self) -> Vec<Place> {
        self.ask.list(
            "SELECT DISTINCT file_path, line_start FROM calls
             WHERE provenance = 'fixture' AND callee_name = ?1 AND callee_symbol_id IS NULL
             ORDER BY 1, 2",
            [&*self.rename.old_name],
            |row| {
                Ok(Place {
                    file_path: row.get(0)?,
                    line_start: row.get(1)?,
                    reason: Some("codemap doesn't know which fixture this is".to_owned()),
                })
            },
        )
    }

    /// Two fixtures with one name hide each other, also one of an installed plugin.
    fn check_new_fixture(&self) -> Result<(), String> {
        let new_name = &*self.rename.new_name;
        let taken = self.ask.texts(
            "SELECT s.file_path || ':' || s.name_line FROM symbols s
             JOIN decorators d ON d.target_symbol_id = s.id
             WHERE s.name = ?1 AND (d.name = 'fixture' OR d.name LIKE '%.fixture')
             UNION SELECT file_path || ':' || line_start FROM calls
             WHERE provenance = 'fixture' AND callee_name = ?1 ORDER BY 1",
            [new_name],
        );
        taken.first().map_or(Ok(()), |place| {
            Err(format!("{place} has a fixture \"{new_name}\" already. Choose another name."))
        })
    }

    /// A fixture can stand for another one of its name, also for tests that get it only
    /// through a third one. Without it, they would get the other.
    fn check_is_alone(&self, symbol: &Symbol) -> Result<(), String> {
        let old_name = &*self.rename.old_name;
        let others: Vec<(String, u32)> = self.ask.list(
            "SELECT DISTINCT s.file_path, s.name_line FROM symbols s
             JOIN decorators d ON d.target_symbol_id = s.id
             WHERE s.name = ?1 AND (d.name = 'fixture' OR d.name LIKE '%.fixture')
               AND NOT (s.file_path = ?2 AND s.name_line = ?3) ORDER BY 1, 2",
            params![old_name, symbol.file, symbol.line],
            |row| Ok((row.get(0)?, row.get(1)?)),
        );
        // A module that `pytest_plugins` names counts for all tests.
        let counts_for = |holder: &str, file: &str| {
            reaches(holder, file) || !has_tests(holder) && name_of(holder) != "conftest.py"
        };
        let other = others
            .iter()
            .find(|(file, _)| counts_for(file, &symbol.file) || counts_for(&symbol.file, file));
        other.map_or(Ok(()), |(file, line)| {
            Err(format!(
                "{file}:{line} is another fixture \"{old_name}\", and some tests would get it instead. codemap can't rename one of them alone."
            ))
        })
    }

    /// `@pytest.fixture(name="db")`
    fn has_other_name(&self, symbol: &Symbol, files: &[File]) -> bool {
        let Some(file) = files.iter().find(|file| file.path == symbol.file) else { return false };
        let head = self.ask.list(
            "SELECT line_start, name_line FROM symbols
             WHERE file_path = ?1 AND name = ?2 AND name_line = ?3",
            params![symbol.file, self.rename.old_name, symbol.line],
            |row| Ok((row.get::<_, u32>(0)?, row.get::<_, u32>(1)?)),
        );
        head.iter().any(|(start, end)| {
            let lines = file.text.split('\n').zip(1..);
            let mut own = lines.filter(|(_, at)| (*start..*end).contains(at));
            own.any(|(line, _)| line.contains("name=") || line.contains("name ="))
        })
    }
}

/// Whether a test in `file` finds the fixtures of `holder`.
pub(crate) fn reaches(holder: &str, file: &str) -> bool {
    let folder = folder_of(holder);
    holder == file
        || name_of(holder) == "conftest.py"
            && (folder == "." || file.starts_with(&format!("{folder}/")))
}

/// Whether pytest and unittest look for tests in a file, unless a setting says more.
pub(crate) fn has_tests(path: &str) -> bool {
    let name = name_of(path);
    name.starts_with("test") || name.ends_with("_test.py")
}

/// `getfixturevalue(name)`
pub(super) fn asks_by_text(file: &File) -> bool {
    let mut asks = file.text.split("getfixturevalue(").skip(1);
    asks.any(|rest| !rest.trim_ascii_start().starts_with(['"', '\'']))
}

/// A text with the name can mean the fixture in `parametrize("db", …)`, and where a file
/// calls `getfixturevalue(name)`. The index has all other ones.
pub(super) fn may_be_one(files: &[File], place: &Place) -> bool {
    if place.reason.as_deref() != Some(HAS_NAME) {
        return true;
    }
    let file = files.iter().find(|file| file.path == place.file_path);
    if file.is_some_and(asks_by_text) {
        return true;
    }
    let at = usize::try_from(place.line_start).unwrap_or_default();
    let mut lines = file.map_or("", |file| &file.text).split('\n').skip(at.saturating_sub(2));
    let (above, own) = (lines.next().unwrap_or_default(), lines.next().unwrap_or_default());
    above.trim_ascii_end().ends_with("parametrize(")
        || own.contains("parametrize(")
        || own.contains("indirect")
}
