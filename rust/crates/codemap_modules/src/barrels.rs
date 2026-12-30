use rusqlite::Connection;

/// Sets `files.is_barrel`: a file that only passes on what others declare.
pub(crate) fn mark_barrels(db: &Connection) -> rusqlite::Result<()> {
    db.execute(
        "UPDATE files
         SET is_barrel = EXISTS (
             SELECT 1 FROM exports e WHERE e.file_path = files.path
           )
           AND NOT EXISTS (
             SELECT 1 FROM exports e
             WHERE e.file_path = files.path AND e.is_re_export = 0
           )
           AND NOT EXISTS (
             SELECT 1 FROM symbols s
             WHERE s.file_path = files.path
               AND s.kind IN ('function', 'const', 'let', 'var', 'class', 'enum',
                              'method', 'getter', 'setter', 'property')
           )
         WHERE language IN ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs')",
        [],
    )?;
    Ok(())
}
