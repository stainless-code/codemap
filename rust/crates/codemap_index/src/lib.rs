//! Fills the index of a project: reads all files, and writes their rows and
//! everything that is derived from them in one transaction.

mod bases;
mod changes;
mod churn;
mod commit;
mod copies;
mod copy;
mod coverage;
mod database;
mod draft;
mod files;
mod fingerprint;
mod freshness;
mod full;
mod go;
mod hand_over;
mod imports_only;
mod inspect;
mod languages;
mod lock;
mod memory;
mod on_disk;
mod open;
mod part;
mod phases;
mod pool;
mod projects;
mod python;
mod read;
mod read_ahead;
mod report;
mod rows;
mod rules;
mod run;
mod session;
mod settings;
mod start;
mod symbol_code;
mod update;
mod worktree;

use std::path::PathBuf;
use std::thread;
use std::time::{Duration, SystemTime};

use codemap_project::{Config, git, paths};

pub use bases::{
    UNFINISHED, base_folder, create_base_folder, remove_base, remove_old_bases, start_of_base_names,
};
pub use commit::{CommitToIndex, index_commit};
pub use coverage::{Extent, IndexCoverage};
pub use database::{check_database, replace_if_damaged};
pub use fingerprint::{
    go_modules, modules, python_manifests, python_modules, settings_of, tsconfig,
};
pub use freshness::{AutoIndexed, Freshness};
pub use full::index_in_memory;
pub use hand_over::HandOver;
pub use imports_only::read_imports;
pub use inspect::has_current_files;
pub use lock::{Lock, Running, is_alive};
pub use memory::{Current, KnownFiles, Memory};
pub use open::{
    Need, Opened, count_files, has_index, has_whole_index, open_current, open_if_current,
    open_imports, open_only_imports, open_part, update_for_server,
};
pub use part::{Choose, Part};
pub use read::is_known_extension;
pub use run::{Mode, Problem, run_files, run_full, run_update};
pub use start::Start;
pub use symbol_code::{Indexed, Place, SymbolCode, SymbolReader};

/// One line for the person who runs codemap.
#[derive(Debug)]
pub enum Line {
    /// For stdout
    Result(String),
    /// For stderr
    Note(String),
    /// For stderr too, but only when somebody asked for the run, and not when a
    /// question needed an index.
    Detail(String),
}

/// Whether the index has this file. Without an index it doesn't.
pub fn is_indexed(config: &Config, path: &str) -> bool {
    config.database.exists()
        && codemap_db::open_read_only(&config.database).is_ok_and(|db| {
            let sql = "SELECT 1 FROM files WHERE path = ?";
            db.prepare(sql).and_then(|mut find| find.exists([path])).unwrap_or(false)
        })
}

/// The checkout that a path belongs to, if this index doesn't answer for it.
pub fn other_checkout(config: &Config, path: &str) -> Option<PathBuf> {
    let checkout = git::other_checkout(&config.root, path)?;
    // Without a repository around them, the files of several are in one index.
    let folder = paths::in_project(&config.root, &checkout.to_string_lossy());
    let is_known = codemap_db::open_read_only(&config.database).is_ok_and(|db| {
        let sql = "SELECT 1 FROM files WHERE substr(path, 1, length(?1)) = ?1";
        db.prepare(sql).and_then(|mut find| find.exists([format!("{folder}/")])).unwrap_or(false)
    });
    (!is_known).then_some(checkout)
}

/// The same for `affected`, which knows who imports a file of a submodule or of a
/// clone in the project.
pub fn checkout_without_importers(config: &Config, path: &str) -> Option<PathBuf> {
    other_checkout(config, path).filter(|checkout| {
        !checkout.starts_with(paths::canonical(&config.root))
            || git::share_repository(&config.root, checkout)
    })
}

/// Milliseconds since 1970.
fn now() -> i64 {
    let passed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
    i64::try_from(passed.as_millis()).unwrap_or(i64::MAX)
}

/// A time that is later than everything before this call, for a run that begins.
///
/// The times of files are finer than a millisecond. What changed in the one that
/// has just begun would count as newer than the run, such as the folder of the
/// project, in which codemap has just made its own. Then the next question would
/// look at it again for nothing.
fn after_now() -> i64 {
    let before = now();
    loop {
        // The clock can be set back meanwhile.
        let time = now();
        if time != before {
            return time;
        }
        thread::sleep(Duration::from_micros(100));
    }
}
