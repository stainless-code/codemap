//! Which name means what, and who calls whom. See `README.md`.

mod bindings;
mod calls;
mod heritage;
mod index;
mod sql;
mod texts;

use rusqlite::Connection;

use crate::index::Index;
use crate::texts::Texts;

/// Fills `bindings`, the bases in `type_heritage`, the targets in `calls`, and
/// `call_sources` for the whole index. Run it inside the transaction of the
/// rebuild, after the imports are resolved.
///
/// `is_library(file, source)` says whether an import that led to no file of
/// the project belongs to a library: `import "react"` does, a relative path or
/// an alias that leads nowhere doesn't.
pub fn rebuild(
    db: &Connection,
    is_library: &mut dyn FnMut(&str, &str) -> bool,
) -> rusqlite::Result<()> {
    let mut texts = Texts::new();
    let index = Index::load(db, &mut texts)?;
    bindings::rebuild(db, &index, &mut texts)?;
    heritage::resolve(db, &index, &mut texts)?;
    calls::resolve(db, &index, &mut texts, is_library)
}
