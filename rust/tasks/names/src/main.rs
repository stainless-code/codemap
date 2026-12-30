use std::error::Error;
use std::io::{self, Write};
use std::time::Instant;
use std::{env, fs, process};

use rustc_hash::FxHashSet;

const USAGE: &str = "usage: names <expected.db> <out.db> <libraries.jsonl>

Copies an index of the TypeScript version, empties what `codemap_names` fills,
and lets it fill that again. `tasks/names/libraries.ts` writes the third file.";

const CLEAR: &str = include_str!("../../../crates/codemap_names/tests/clear.sql");

/// The TypeScript version creates them after this step.
const LINK_INDEXES: &str = "
    DROP INDEX idx_bindings_resolved;
    DROP INDEX idx_bindings_kind;
    DROP INDEX idx_calls_callee_symbol;
    DROP INDEX idx_calls_resolution;";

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
    codemap_db::rebuild(&mut db, |db| db.execute_batch(&format!("{LINK_INDEXES}{CLEAR}")))?;
    let started = Instant::now();
    let elapsed = codemap_db::rebuild(&mut db, |db| {
        codemap_names::rebuild(db, &mut |file, source| libraries.contains(&(file, source)))?;
        let elapsed = started.elapsed();
        codemap_db::create_link_indexes(db).map(|()| elapsed)
    })?;
    writeln!(out, "{} ms", elapsed.as_millis())?;
    Ok(())
}
