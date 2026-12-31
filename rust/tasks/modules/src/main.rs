//! For the comparison with the TypeScript version: takes an index of it, empties
//! what `codemap_modules` fills, and fills it again.

mod given;

use std::error::Error;
use std::io::{self, Write};
use std::path::Path;
use std::time::Instant;

use codemap_db::rusqlite::Connection;
use codemap_modules::{Modules, Tsconfig};
use given::Given;

const USAGE: &str = "usage: modules <project> <expected.db> <new.db> [settings.json]

Writes <new.db>: a copy of <expected.db> in which codemap_modules has filled
imports.resolved_path, exports.re_export_resolved_path,
dynamic_imports.resolved_path and files.is_barrel, and the tables dependencies,
package_entries, declared_packages, package_mentions, module_cycles and
re_export_chains. Compare both with tasks/compare.ts.

With the settings that settings.ts prints also resolution_coverage,
import_folders, tsconfig_files, tracked_manifests and index_fingerprint in meta.

The times go to stderr. stdout gets the imports of libraries, as
tasks/names/libraries.ts prints them.";

const EMPTY: &str = "
    UPDATE imports SET resolved_path = NULL;
    UPDATE exports SET re_export_resolved_path = NULL;
    UPDATE dynamic_imports SET resolved_path = NULL;
    UPDATE files SET is_barrel = 0;
    DELETE FROM dependencies;
    DELETE FROM package_entries;
    DELETE FROM declared_packages;
    DELETE FROM package_mentions;
    DELETE FROM module_cycles;
    DELETE FROM re_export_chains;
    DELETE FROM meta WHERE key IN ('resolution_coverage', 'import_folders', 'tsconfig_files',
                                   'tracked_manifests', 'index_fingerprint');";

const IMPORTS: &str = "
    SELECT file_path, source FROM imports
    UNION SELECT file_path, source FROM import_specifiers";

fn main() -> Result<(), Box<dyn Error>> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let [project, expected, new, settings @ ..] = arguments.as_slice() else {
        return Err(USAGE.into());
    };
    let settings = settings.first().map(std::fs::read_to_string).transpose()?;
    let given: Option<Given> = settings.as_deref().map(serde_json::from_str).transpose()?;
    let root = Path::new(project);
    std::fs::copy(expected, new)?;
    let mut db = codemap_db::open(Path::new(new))?;
    drop_indexes(&db)?;
    db.execute_batch(EMPTY)?;
    // Views that an older index lacks.
    codemap_db::create_tables(&db)?;
    // The indexes of these tables are on a column that has another name in Rust.
    // What is in it doesn't matter here.
    rename_paths(&db, "file_path", "file")?;

    let modules = codemap_db::rebuild(&mut db, |db| -> Result<_, Box<dyn Error>> {
        let mut start = Instant::now();
        let mut step = |name: &str| {
            let time = start.elapsed();
            start = Instant::now();
            writeln!(io::stderr(), "{name}: {} ms", time.as_millis())
        };
        let inputs = given.as_ref().map(|given| given.read_inputs(root));
        step("read the inputs")?;
        let modules = Modules::new(root, given.as_ref().map_or(Tsconfig::Nearest, Given::tsconfig));
        modules.resolve_imports(db)?;
        step("resolve_imports")?;
        codemap_db::create_indexes(db)?;
        step("(create_indexes)")?;
        modules.link(db)?;
        step("link")?;
        if let Some((inputs, fingerprint)) = inputs {
            let listed_at = codemap_db::meta(db, "files_listed_at")?.ok_or("no files_listed_at")?;
            modules.write_meta(db, &inputs, listed_at.parse()?)?;
            codemap_db::set_meta(db, "index_fingerprint", &fingerprint.to_string())?;
            step("write_meta")?;
        }
        Ok(modules)
    })?;
    rename_paths(&db, "file", "file_path")?;
    db.execute_batch("DROP TRIGGER number_file; DROP TABLE file_numbers;")?;
    print_libraries(&db, &modules)
}

fn rename_paths(db: &Connection, from: &str, to: &str) -> codemap_db::rusqlite::Result<()> {
    // SQLite would check them, and they need more than this index has.
    db.execute_batch(
        "DROP VIEW IF EXISTS temp.calls; DROP VIEW IF EXISTS temp.\"references\";",
    )?;
    ["calls", "references"].iter().try_for_each(|table| {
        db.execute_batch(&format!("ALTER TABLE \"{table}\" RENAME COLUMN {from} TO {to}"))
    })
}

fn print_libraries(db: &Connection, modules: &Modules) -> Result<(), Box<dyn Error>> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    let mut statement = db.prepare(IMPORTS)?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let (file, source): (String, String) = (row.get(0)?, row.get(1)?);
        if modules.is_library(&file, &source) {
            writeln!(out, "{}", serde_json::json!([file, source]))?;
        }
    }
    Ok(out.flush()?)
}

/// A rebuild creates them after the rows.
fn drop_indexes(db: &Connection) -> codemap_db::rusqlite::Result<()> {
    let names: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    for name in names {
        db.execute_batch(&format!("DROP INDEX {name}"))?;
    }
    Ok(())
}
