//! Which name means what, and who calls whom. See `README.md`.

mod bindings;
mod calls;
mod heritage;
mod implementers;
mod index;
mod reach;
mod rust;
mod sql;
mod surface;
mod texts;

pub use calls::KNOWN_KEY;
use rusqlite::Connection;
pub use rust::{RustBefore, link_rust};

use crate::index::Index;
pub use crate::reach::{Changes, Reach};
use crate::sql::Chosen;
use crate::texts::Texts;

/// The names of a whole index. Use it inside the transaction of the rebuild,
/// after the imports are resolved, and call the three steps in this order.
pub struct Names<'db> {
    db: &'db Connection,
    texts: Texts,
    index: Index,
}

impl<'db> Names<'db> {
    pub fn load(db: &'db Connection) -> rusqlite::Result<Self> {
        let mut texts = Texts::new();
        let index = Index::load(db, &mut texts)?;
        Ok(Self { db, texts, index })
    }

    /// Fills `bindings`.
    pub fn bind(&mut self) -> rusqlite::Result<()> {
        bindings::rebuild(self.db, &self.index, &mut self.texts)
    }

    /// Fills the bases in `type_heritage`.
    pub fn resolve_heritage(&mut self) -> rusqlite::Result<()> {
        heritage::resolve(self.db, &mut self.index, &mut self.texts, &Chosen::ALL)?;
        implementers::resolve(self.db, &mut self.index, &mut self.texts)
    }

    /// Fills the targets in `calls`, and `call_sources`.
    ///
    /// `is_library(file, source)` says whether an import that led to no file of
    /// the project belongs to a library: `import "react"` does, a relative path
    /// or an alias that leads nowhere doesn't.
    pub fn resolve_calls(
        &mut self,
        is_library: &mut dyn FnMut(&str, &str) -> bool,
    ) -> rusqlite::Result<()> {
        calls::resolve(self.db, &self.index, &mut self.texts, is_library)
    }
}

/// The names that an update has to link again. Call the three steps in this
/// order, after the imports are resolved.
pub struct ChangedNames<'db> {
    db: &'db Connection,
    texts: Texts,
    index: Index,
    reach: Reach,
}

/// Of more files, all calls are followed. Then each file is loaded only once.
const MOST_FILES_SHARE: usize = 3;

impl<'db> ChangedNames<'db> {
    pub fn load(db: &'db Connection, reach: Reach) -> rusqlite::Result<Self> {
        let mut texts = Texts::new();
        let files: u32 = db.query_row("SELECT count(*) FROM files", [], |row| row.get(0))?;
        let files = files as usize;
        let is_most = reach.bindings.len().max(reach.callers.len()) > files / MOST_FILES_SHARE;
        let index =
            if is_most { Index::load(db, &mut texts)? } else { Index::empty(db, &mut texts)? };
        Ok(Self { db, texts, index, reach })
    }

    /// Updates `bindings`.
    pub fn bind(&mut self) -> rusqlite::Result<()> {
        bindings::update(self.db, &mut self.index, &mut self.texts, &self.reach.bindings)
    }

    /// Updates the bases in `type_heritage`.
    pub fn resolve_heritage(&mut self) -> rusqlite::Result<()> {
        let files = Chosen::only(self.reach.heritage.iter().map(String::as_str));
        heritage::resolve(self.db, &mut self.index, &mut self.texts, &files)?;
        let mut changed = self.reach.heritage.iter().chain(&self.reach.bindings);
        if changed.any(|path| codemap_text::has_go_ending(path)) {
            implementers::resolve(self.db, &mut self.index, &mut self.texts)?;
        }
        Ok(())
    }

    /// Updates the targets in `calls`, and `call_sources`. `is_library` is that
    /// of [`Names::resolve_calls`].
    pub fn resolve_calls(
        &mut self,
        is_library: &mut dyn FnMut(&str, &str) -> bool,
    ) -> rusqlite::Result<()> {
        let files = if calls::have_test_globals_changed(self.db)? {
            self.db
                .prepare("SELECT path FROM files")?
                .query_map([], |row| row.get(0))?
                .collect::<rusqlite::Result<_>>()?
        } else {
            self.reach.calls(self.db)?
        };
        calls::update(self.db, &mut self.index, &mut self.texts, &files, is_library)
    }
}

/// All steps at once.
pub fn rebuild(
    db: &Connection,
    is_library: &mut dyn FnMut(&str, &str) -> bool,
) -> rusqlite::Result<()> {
    let mut names = Names::load(db)?;
    names.bind()?;
    names.resolve_heritage()?;
    names.resolve_calls(is_library)
}
