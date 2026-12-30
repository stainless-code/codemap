//! Which name means what, and who calls whom. See `README.md`.

mod bindings;
mod calls;
mod heritage;
mod index;
mod sql;
mod texts;

pub use calls::KNOWN_KEY;
use rusqlite::Connection;

use crate::index::Index;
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
        heritage::resolve(self.db, &self.index, &mut self.texts)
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
