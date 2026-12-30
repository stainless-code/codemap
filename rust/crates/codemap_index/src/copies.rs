//! Copied code, for whoever turned that on.

use codemap_clones::Found;
use codemap_db::rusqlite::{self, Connection};
use codemap_project::config::Clones;

use crate::phases::Phase;
use crate::session::Session;

/// Finds all groups anew. The files and their tokens have to be stored.
pub(crate) fn find(
    db: &Connection,
    config: &Clones,
    session: &mut Session,
) -> rusqlite::Result<()> {
    if !config.enabled {
        return Ok(());
    }
    session.phases.enter(Phase::Clones);
    let Clones { min_tokens, mode, .. } = config;
    let Found { groups, instances } = codemap_clones::find_copies(db, *min_tokens)?;
    session.detail(format!(
        "[clones] {groups} groups / {instances} instances (mode={mode}, min_tokens={min_tokens})"
    ));
    Ok(())
}
