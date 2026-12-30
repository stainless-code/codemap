//! Prints the rows of `module_object_uses`, to compare them with the table of
//! the TypeScript version.
use std::env;
use std::error::Error;
use std::path::PathBuf;

fn main() -> Result<(), Box<dyn Error>> {
    let database = env::args().nth(1).map(PathBuf::from).ok_or("the path of an index")?;
    let db = codemap_db::open_read_only(&database)?;
    let started = std::time::Instant::now();
    let uses = codemap_impact::all_module_object_uses(&db)?;
    eprintln!("{} rows in {} ms", uses.len(), started.elapsed().as_millis());
    for found in uses {
        let place = found.place;
        println!("{}|{}|{}|{}", found.module, found.name, place.file_path, place.line_start);
    }
    Ok(())
}
