//! For the comparison with the TypeScript version: takes an index of it, empties
//! what `codemap_modules` fills, and fills it again.

use std::error::Error;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

use codemap_db::rusqlite::Connection;
use codemap_modules::{Modules, Tsconfig};

const USAGE: &str = "usage: modules [--tsconfig none|<path>] <project> <expected.db> <new.db>

Writes <new.db>: a copy of <expected.db> in which codemap_modules has filled
imports.resolved_path, exports.re_export_resolved_path,
dynamic_imports.resolved_path and files.is_barrel, and the tables dependencies,
package_entries, declared_packages, package_mentions, module_cycles and
re_export_chains. Compare both with tasks/compare.ts.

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
    DELETE FROM re_export_chains;";

const IMPORTS: &str = "
    SELECT file_path, source FROM imports
    UNION SELECT file_path, source FROM import_specifiers";

fn main() -> Result<(), Box<dyn Error>> {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    let (tsconfig, rest) = match arguments[..] {
        ["--tsconfig", "none", ref rest @ ..] => (Tsconfig::None, rest),
        ["--tsconfig", path, ref rest @ ..] => (Tsconfig::File(PathBuf::from(path)), rest),
        ref rest => (Tsconfig::Nearest, rest),
    };
    let [project, expected, new] = *rest else {
        return Err(USAGE.into());
    };
    std::fs::copy(expected, new)?;
    let mut db = codemap_db::open(Path::new(new))?;
    drop_indexes(&db)?;
    db.execute_batch(EMPTY)?;

    let modules = codemap_db::rebuild(&mut db, |db| -> Result<_, Box<dyn Error>> {
        let mut start = Instant::now();
        let mut step = |name: &str| {
            let time = start.elapsed();
            start = Instant::now();
            writeln!(io::stderr(), "{name}: {} ms", time.as_millis())
        };
        let modules = Modules::new(Path::new(project), tsconfig);
        modules.resolve_imports(db)?;
        step("resolve_imports")?;
        codemap_db::create_indexes(db)?;
        step("(create_indexes)")?;
        modules.link(db)?;
        step("link")?;
        Ok(modules)
    })?;
    print_libraries(&db, &modules)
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
