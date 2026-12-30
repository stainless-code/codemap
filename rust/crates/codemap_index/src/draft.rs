//! An index that nobody sees before it is complete.

use std::path::PathBuf;

use codemap_db::{delete, put_in_place, unfinished};
use codemap_project::Config;

use crate::run::Problem;

/// Whatever takes several steps writes into this. A run that is killed or fails
/// on the way leaves what was there before.
pub(crate) struct Draft {
    config: Config,
    place: PathBuf,
}

impl Draft {
    /// Whoever calls this holds the lock.
    pub(crate) fn new(config: &Config) -> Result<Self, Problem> {
        let place = config.database.clone();
        let database = unfinished(&place);
        delete(&database)?;
        Ok(Self { config: Config { database, ..config.clone() }, place })
    }

    /// For everything that works on the draft instead of the index.
    pub(crate) const fn config(&self) -> &Config {
        &self.config
    }

    /// After all connections are closed.
    pub(crate) fn finish(self) -> Result<(), Problem> {
        let database = &self.config.database;
        let db = codemap_db::open(database)?;
        // Only the file itself gets the new name.
        db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        db.close().map_err(|(_, error)| error)?;
        Ok(put_in_place(database, &self.place)?)
    }
}

impl Drop for Draft {
    fn drop(&mut self) {
        // The next run removes what is left.
        drop(delete(&self.config.database));
    }
}
