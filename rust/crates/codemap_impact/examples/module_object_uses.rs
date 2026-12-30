//! Prints the rows of `module_object_uses`, to compare them with the table of
//! the TypeScript version.

use std::env;
use std::error::Error;
use std::io::{self, BufWriter, Write};
use std::path::PathBuf;

fn main() -> Result<(), Box<dyn Error>> {
    let database = env::args().nth(1).map(PathBuf::from).ok_or("the path of an index")?;
    let db = codemap_db::open_read_only(&database)?;
    let mut out = BufWriter::new(io::stdout());
    for found in codemap_impact::all_module_object_uses(&db)? {
        let place = found.place;
        writeln!(out, "{}|{}|{}|{}", found.module, found.name, place.file_path, place.line_start)?;
    }
    Ok(())
}
