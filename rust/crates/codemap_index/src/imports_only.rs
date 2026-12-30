//! Who imports whom, for a question that comes before there is an index.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use codemap_css::Stylesheet;
use codemap_db::rows::{Cell, Rows, Table};
use codemap_db::rusqlite::Connection;
use codemap_db::{FileStore, create_indexes, create_tables};
use codemap_js::{Allocator, FileRows, ScriptRows, extract, extract_script_parts};
use codemap_modules::Modules;

use crate::Problem;
use crate::files::threads;
use crate::pool::{Finished, Pool, Work};
use crate::read::{is_script, language_of, read_text, time_limit};
use crate::rows::{add_script_parts, add_stylesheet, add_test_suites};

/// An index in memory of these files of the project, with nothing but the files,
/// their imports, `dependencies` and `test_suites`. Files that can't be read are
/// left out.
pub fn read_imports(
    root: PathBuf,
    paths: Vec<String>,
    modules: &Modules,
) -> Result<Connection, Problem> {
    let db = Connection::open_in_memory()?;
    create_tables(&db)?;
    db.execute_batch("BEGIN")?;
    let total = paths.len();
    let files = Arc::new(Files { root, paths });
    let mut pool = Pool::start(Arc::clone(&files), total, threads())?;
    let mut store = FileStore::new(&db)?;
    for path in &files.paths {
        match pool.next()?.expect("one for each path") {
            Finished::Read(rows) => rows.iter().try_for_each(|rows| store.add(rows))?,
            // The file is there, and nobody knows what it imports.
            Finished::Crashed(_) | Finished::TimedOut(_) => store.add(&rows_of_file(path).0)?,
        }
    }
    drop(store);
    modules.resolve_imports(&db)?;
    create_indexes(&db)?;
    db.execute_batch("COMMIT")?;
    Ok(db)
}

struct Files {
    root: PathBuf,
    paths: Vec<String>,
}

impl Work for Files {
    type Output = Option<Rows>;

    fn time_limit(&self, index: usize) -> Duration {
        time_limit(&self.root.join(&self.paths[index]))
    }

    fn read(&self, index: usize) -> Option<Rows> {
        let path = &*self.paths[index];
        let (source, _) = read_text(&self.root.join(path)).ok()?;
        let (mut rows, place) = rows_of_file(path);
        let arena = Allocator::new();
        match language_of(path) {
            "css" if codemap_css::is_too_deep(&source) => {}
            "css" => {
                let Stylesheet { imports, .. } = codemap_css::extract(&source, path);
                add_stylesheet(&mut rows, place, &Stylesheet { imports, ..Stylesheet::default() });
            }
            language if is_script(language) => {
                let FileRows { imports, exports, dynamic_imports, test_suites, .. } =
                    extract(&arena, &source, path);
                let parts = ScriptRows { imports, exports, dynamic_imports, ..Default::default() };
                add_script_parts(&mut rows, place, &parts);
                add_test_suites(&mut rows, place, &test_suites);
            }
            _ => {
                if let Some(parts) = extract_script_parts(&arena, &source, path) {
                    add_script_parts(&mut rows, place, &parts);
                }
            }
        }
        Some(rows)
    }
}

/// With the path, which the other rows need.
fn rows_of_file(path: &str) -> (Rows, Cell) {
    let mut rows = Rows::default();
    let place = rows.text(path);
    rows.table(Table::Files, [()], |row, ()| {
        row.add(&[&place, &"", &0_i64, &0_u32, &"", &0_i64, &0_i64, &false]);
    });
    (rows, place)
}
