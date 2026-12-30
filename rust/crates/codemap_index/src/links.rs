//! Only what leads from file to file, for a question about nothing else.

use std::sync::Arc;

use codemap_db::rows::Table;
use codemap_db::rusqlite::{Connection, Transaction};
use codemap_db::{FileStore, create_in_memory, create_indexes, create_tables};
use codemap_project::Config;

use crate::files::{content_of, threads};
use crate::fingerprint::modules;
use crate::pool::Pool;
use crate::read::Files;
use crate::run::Problem;

const TABLES: [Table; 5] =
    [Table::Files, Table::Imports, Table::Exports, Table::DynamicImports, Table::TestSuites];

/// An index in memory with the imports, the exports and the tests of these files.
/// It takes a fraction of the time of a whole one, and nothing is written.
pub(crate) fn index_links(config: &Config, paths: &[String]) -> Result<Connection, Problem> {
    let files =
        Files { root: config.root.clone(), paths: paths.to_vec(), wants_clone_tokens: false };
    let mut pool = Pool::start(Arc::new(files), paths.len(), threads())?;
    let write = |db: &Transaction| -> Result<(), Problem> {
        create_tables(db)?;
        let mut store = FileStore::new(db)?;
        for path in paths {
            let finished = pool.next()?.expect("one for each path");
            if let Ok(content) = content_of(&config.root, path, finished) {
                store.add_only(&content.rows, &TABLES)?;
            }
        }
        modules(config).resolve_imports(db)?;
        create_indexes(db)?;
        Ok(())
    };
    Ok(create_in_memory(write)?.0)
}
