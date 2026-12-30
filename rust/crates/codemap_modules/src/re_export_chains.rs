use rusqlite::{Connection, params};

use crate::export_graph::ExportGraph;

/// Fills `re_export_chains`.
pub(crate) fn write_re_export_chains(
    db: &Connection,
    exports: &ExportGraph,
) -> rusqlite::Result<()> {
    let mut insert = db.prepare(
        "INSERT INTO re_export_chains (from_file, from_name, to_file, to_name, hops, truncated)
         VALUES (?, ?, ?, ?, ?, ?)",
    )?;
    for (file, name, origin) in exports.re_exports() {
        insert.execute(params![
            exports.text(file),
            exports.text(name),
            exports.text(origin.file),
            exports.text(origin.name),
            origin.hops,
            origin.is_truncated,
        ])?;
    }
    Ok(())
}
