use std::error::Error;
use std::io::{self, Write};
use std::time::Instant;
use std::{env, fs, process};

use rustc_hash::FxHashSet;

const USAGE: &str = "usage: names <expected.db> <out.db> <libraries.jsonl>

Copies an index of the TypeScript version, empties what `codemap_names` fills,
and lets it fill that again. `tasks/names/libraries.ts` writes the third file.";

const CLEAR: &str = include_str!("../../../crates/codemap_names/tests/clear.sql");

/// The indexes of these tables get new ones, or come after this step.
const MAKE_ROOM: &str = "
    DROP INDEX idx_bindings_resolved;
    DROP INDEX idx_calls_callee_symbol;
    DROP INDEX idx_calls_resolution;
    DROP INDEX idx_calls_caller;
    DROP INDEX idx_calls_callee;
    DROP INDEX idx_calls_position;
    DROP INDEX idx_references_name;
    DROP INDEX idx_references_file;
    DROP VIEW IF EXISTS temp.calls;
    DROP VIEW IF EXISTS temp.\"references\";
    ALTER TABLE calls RENAME TO plain_calls;
    ALTER TABLE \"references\" RENAME TO plain_references;";
const WITH_NUMBERS: &str = include_str!("with_numbers.sql");
const WITHOUT_NUMBERS: &str = include_str!("without_numbers.sql");

fn main() -> Result<(), Box<dyn Error>> {
    let mut out = io::stdout().lock();
    let arguments: Vec<_> = env::args().skip(1).collect();
    let [expected, copy, libraries] = arguments.as_slice() else {
        writeln!(out, "{USAGE}")?;
        process::exit(2);
    };
    let libraries = fs::read_to_string(libraries)?;
    let libraries: FxHashSet<(&str, &str)> =
        libraries.split_terminator('\n').map(serde_json::from_str).collect::<Result<_, _>>()?;
    for end in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(format!("{copy}{end}"));
    }
    fs::copy(expected, copy)?;

    let mut db = codemap_db::open(copy.as_ref())?;
    codemap_db::rebuild(&mut db, |db| {
        db.execute_batch(MAKE_ROOM)?;
        codemap_db::create_tables(db)?;
        db.execute_batch(WITH_NUMBERS)?;
        db.execute_batch(&CLEAR.replace("UPDATE calls", "UPDATE main.calls"))?;
        codemap_db::create_indexes(db)
    })?;
    let started = Instant::now();
    let elapsed = codemap_db::rebuild(&mut db, |db| {
        codemap_names::rebuild(db, &mut |file, source| libraries.contains(&(file, source)))?;
        let elapsed = started.elapsed();
        codemap_db::create_link_indexes(db).map(|()| elapsed)
    })?;
    codemap_db::rebuild(&mut db, |db| db.execute_batch(WITHOUT_NUMBERS))?;
    writeln!(out, "{} ms", elapsed.as_millis())?;
    Ok(())
}
