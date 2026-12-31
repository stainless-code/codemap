//! Which file an import of Rust leads to. `codemap_crates` knows it; this asks it the
//! way that all languages are asked.
//!
//! An import leads to the file that declares its last name, also through `pub use`:
//! in most crates, everybody takes everything from `lib.rs`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use codemap_crates::{Crates, Outside};
use rusqlite::Connection;

use crate::language::{Language, LanguageModules, Target};

pub struct RustModules {
    root: PathBuf,
    manifests: Vec<String>,
    /// Once the rows of all files are there.
    crates: OnceLock<Arc<Crates>>,
}

pub static RUST: Language = Language {
    name: "rust",
    has: codemap_crates::is_rust,
    is_manifest: codemap_crates::is_manifest,
    what_counts: codemap_crates::what_counts,
    resolves_while_reading: false,
    has_edges_from_names: true,
};

impl RustModules {
    /// `manifests` are all files with the name `Cargo.toml`.
    pub fn new(root: &Path, manifests: &[String]) -> Self {
        let root = crate::paths::real_path(root);
        Self { root, manifests: manifests.to_vec(), crates: OnceLock::new() }
    }

    /// Nothing before the imports are resolved.
    pub fn crates(&self) -> Option<&Arc<Crates>> {
        self.crates.get()
    }
}

impl LanguageModules for RustModules {
    fn language(&self) -> &'static Language {
        &RUST
    }

    fn find(&self, file: &str, module: &str) -> Target {
        let Some(crates) = self.crates.get() else { return Target::Missing };
        match crates.file_of(file, module) {
            Ok(path) => Target::File(path.to_owned()),
            Err(Outside::StandardLibrary) => Target::StandardLibrary,
            Err(Outside::Package) => Target::Package,
            Err(Outside::MissingIn(_) | Outside::Unknown) => Target::Missing,
        }
    }

    /// The `mod` lines say it, and those are in the index: see [`Self::learn`].
    fn could_be_in(&self, _: &str, module: &str, path: &str) -> bool {
        let last = module.rsplit("::").next().unwrap_or(module);
        let stem = path.trim_end_matches(".rs").trim_end_matches("/mod");
        stem.rsplit('/').next() == Some(last)
    }

    fn folders_of(&self, _: &str, _: &str) -> Vec<String> {
        Vec::new()
    }

    fn learn(&self, db: &Connection) -> rusqlite::Result<String> {
        if let Some(crates) = self.crates.get() {
            return Ok(crates.said().to_owned());
        }
        let crates = Crates::load(db, &self.root, &self.manifests)?;
        Ok(self.crates.get_or_init(|| Arc::new(crates)).said().to_owned())
    }
}
