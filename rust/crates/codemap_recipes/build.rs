//! Writes the list of the recipes in `templates/recipes` and of those that only
//! this version has, so that a new file is all that a new recipe needs.

use std::fmt::Write;
use std::path::{Path, PathBuf};
use std::{env, fs, io};

fn main() -> io::Result<()> {
    // Two checkouts can share a target folder, so this must not be from the build
    // of this script.
    println!("cargo::rerun-if-env-changed=CARGO_MANIFEST_DIR");
    let here = env::var_os("CARGO_MANIFEST_DIR")
        .ok_or_else(|| io::Error::other("no CARGO_MANIFEST_DIR"))?;
    let mut files: Vec<PathBuf> = Vec::new();
    for folder in ["../../../templates/recipes", "recipes"] {
        let folder = Path::new(&here).join(folder);
        println!("cargo::rerun-if-changed={}", folder.display());
        for entry in folder.read_dir()? {
            files.push(entry?.path());
        }
    }
    files.retain(|file| file.extension().is_some_and(|extension| extension == "sql"));
    files.sort_by(|a, b| a.file_name().cmp(&b.file_name()));
    let mut list = "&[\n".to_owned();
    for sql in files {
        let id = sql.file_stem().unwrap_or_default().display();
        let (about, sql) = (sql.with_extension("md"), sql.display());
        let about = about.display();
        writeln!(list, "    (\"{id}\", include_str!(r\"{sql}\"), include_str!(r\"{about}\")),")
            .map_err(io::Error::other)?;
    }
    list.push_str("]\n");
    let target = env::var_os("OUT_DIR").ok_or_else(|| io::Error::other("no OUT_DIR"))?;
    fs::write(Path::new(&target).join("bundled.rs"), list)
}
