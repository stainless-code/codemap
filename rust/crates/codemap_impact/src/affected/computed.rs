//! `import_module(name)` in Python: files that code loads by a name, or a path, that
//! only the running program knows.

use codemap_text::load_pattern_of;
use rusqlite::Connection;

use crate::place::Place;
use crate::sql::rows;
use crate::words::{by_count, count};

const LOADS: &str = "
    SELECT d.source_text, d.file_path, d.line_start
    FROM other_language_files f CROSS JOIN dynamic_imports d ON d.file_path = f.path
    WHERE f.language = 'python' AND d.source_kind = 'expression'
    ORDER BY d.file_path, d.line_start";

#[derive(Default)]
pub(super) struct ComputedLoads {
    /// Loads of which a part of the name is fixed, with a file that fits.
    pub(super) fitting: Vec<(String, Place)>,
    /// Those that can load any file.
    open: Vec<Place>,
}

impl ComputedLoads {
    /// Of these files.
    pub(super) fn of(db: &Connection, files: &[&str]) -> rusqlite::Result<Self> {
        let files: Vec<&&str> =
            files.iter().filter(|file| codemap_text::has_python_ending(file)).collect();
        let mut loads = Self::default();
        if files.is_empty() {
            return Ok(loads);
        }
        let all = rows(db, LOADS, [], |row| {
            let place = Place { file_path: row.get(1)?, line_start: row.get(2)? };
            Ok((row.get::<_, String>(0)?, place))
        })?;
        let mut fits = db.prepare_cached("SELECT '/' || ? GLOB ?")?;
        for (expression, place) in all {
            let Some(pattern) = load_pattern_of(&expression, &place.file_path) else {
                loads.open.push(place);
                continue;
            };
            let mut found = None;
            for file in &files {
                let name = file.trim_end_matches(".py").trim_end_matches("/__init__");
                if fits.query_row([name, &pattern], |row| row.get(0))? {
                    found = Some((**file).to_owned());
                    break;
                }
            }
            loads.fitting.extend(found.map(|file| (file, place)));
        }
        Ok(loads)
    }

    pub(super) fn warning(&self) -> Option<String> {
        let first = self.open.first()?;
        Some(format!(
            "codemap affected: {} {} a Python file by a name that only the running program knows, the first one is `{}:{}`. Tests that get to the change only that way are missing.",
            count(self.open.len(), "place"),
            by_count(self.open.len(), "loads", "load"),
            first.file_path,
            first.line_start
        ))
    }
}
