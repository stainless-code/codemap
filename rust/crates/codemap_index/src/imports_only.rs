//! Who imports whom, for a question that comes before there is an index.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use codemap_db::rows::{Cell, Rows, Table};
use codemap_db::rusqlite::Connection;
use codemap_db::{FileStore, create_indexes, create_tables};
use codemap_names::link_rust;
use codemap_project::{Config, Languages};

use crate::Problem;
use crate::files::threads;
use crate::fingerprint;
use crate::languages::{SourceFile, language_of};
use crate::pool::{Finished, Pool, Work};
use crate::projects::Projects;
use crate::read::{first_line, read_text, time_limit};
use crate::rows::add_loads;

/// An index in memory of these files. Files that can't be read are left out.
///
/// It has nothing but their imports, declarations at the top and decorators,
/// `dependencies`, `file_loads` and `test_suites`. For Rust, it also has the names that
/// `dependencies` comes from.
pub fn read_imports(config: &Config, paths: Vec<String>) -> Result<Connection, Problem> {
    Ok(read_imports_until(config, paths, &|| false)?.expect("nothing ends it"))
}

/// Nothing if `is_over` says so on the way.
pub(crate) fn read_imports_until(
    config: &Config,
    paths: Vec<String>,
    is_over: &dyn Fn() -> bool,
) -> Result<Option<Connection>, Problem> {
    let db = Connection::open_in_memory()?;
    create_tables(&db)?;
    db.execute_batch("BEGIN")?;
    let total = paths.len();
    let projects = fingerprint::projects_of(config);
    let files = Arc::new(Files {
        root: config.root.clone(),
        paths,
        projects: projects.clone(),
        languages: config.languages,
    });
    let mut pool = Pool::start(Arc::clone(&files), total, threads())?;
    let mut store = FileStore::new(&db)?;
    for path in &files.paths {
        if is_over() {
            return Ok(None);
        }
        match pool.next()?.expect("one for each path") {
            Finished::Read(rows) => rows.iter().try_for_each(|rows| store.add(rows))?,
            // The file is there, and nobody knows what it imports.
            Finished::Crashed(_) | Finished::TimedOut(_) => {
                let language = language_of(path, "", config.languages).1;
                store.add(&rows_of_file(path, language).0)?;
            }
        }
    }
    drop(store);
    fingerprint::modules_with(config, &projects).resolve_imports(&db)?;
    create_indexes(&db)?;
    if let Some(crates) = projects.crates() {
        link_rust(&db, crates, None)?;
    }
    db.execute_batch("COMMIT")?;
    Ok(Some(db))
}

struct Files {
    root: PathBuf,
    paths: Vec<String>,
    projects: Projects,
    languages: Languages,
}

impl Work for Files {
    type Output = Option<Rows>;

    fn time_limit(&self, index: usize) -> Duration {
        time_limit(&self.root.join(&self.paths[index]))
    }

    fn read(&self, index: usize) -> Option<Rows> {
        let path = &*self.paths[index];
        let (source, _) = read_text(&self.root.join(path)).ok()?;
        let (language, name) = language_of(path, first_line(&source), self.languages);
        let (mut rows, place) = rows_of_file(path, name);
        if let Some(language) = language {
            let file = SourceFile {
                path,
                source: &source,
                wants_clone_tokens: false,
                projects: &self.projects,
                add_to: &|_, _| place,
            };
            language.add_imports_and_tests(&file, &mut rows, place);
        }
        add_loads(&mut rows, path, &source);
        Some(rows)
    }
}

/// With the path, which the other rows need.
fn rows_of_file(path: &str, language: &'static str) -> (Rows, Cell) {
    let mut rows = Rows::default();
    let place = rows.text(path);
    rows.table(Table::Files, [()], |row, ()| {
        row.add(&[&place, &"", &0_i64, &0_u32, &Cell::Fixed(language), &0_i64, &0_i64, &false]);
    });
    (rows, place)
}
