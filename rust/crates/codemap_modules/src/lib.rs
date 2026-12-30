//! Where imports lead, and what follows from that: packages, cycles, barrels.

mod barrels;
mod cycles;
mod disk_spelling;
mod export_graph;
mod imports;
mod json;
mod libraries;
mod loading_links;
mod manifest;
mod memo;
mod own_packages;
mod own_source;
mod packages;
mod paths;
mod pattern;
mod re_export_chains;
mod resolver;
mod specifier;
mod tsconfig;
mod version_range;
mod workspaces;

use std::path::{Path, PathBuf};

use rusqlite::Connection;

pub use export_graph::ExportGraph;
pub use re_export_chains::write_re_export_chains;
pub use resolver::ImportKind;
pub use tsconfig::Tsconfig;

/// The modules of one project, for one run: it remembers what it read from the
/// disk, so the next run needs a new one.
pub struct Modules {
    root: PathBuf,
    resolver: resolver::Resolver,
    libraries: libraries::Libraries,
}

impl Modules {
    pub fn new(root: &Path, tsconfig: Tsconfig) -> Self {
        let root = paths::real_path(root);
        Self {
            resolver: resolver::Resolver::new(&root, tsconfig),
            libraries: libraries::Libraries::new(&root),
            root,
        }
    }

    /// The file that an import in `file` leads to. Both are relative to the project.
    pub fn resolve(&self, file: &str, specifier: &str, kind: ImportKind) -> Option<String> {
        self.resolver.resolve(file, specifier, kind)
    }

    /// Whether an import that leads to no file belongs to a library.
    pub fn is_library(&self, file: &str, specifier: &str) -> bool {
        self.libraries.has(&self.resolver, file, specifier)
    }

    /// Fills `resolved_path` of `imports`, `exports` and `dynamic_imports`, and
    /// the table `dependencies`.
    pub fn resolve_imports(&self, db: &Connection) -> rusqlite::Result<()> {
        imports::resolve_imports(db, &self.resolver)
    }

    /// Fills `files.is_barrel` and the tables about packages, cycles and
    /// re-exports.
    pub fn link(&self, db: &Connection) -> rusqlite::Result<()> {
        self.write_packages(db)?;
        let exports = ExportGraph::load(db)?;
        self.write_cycles(db, &exports)?;
        write_re_export_chains(db, &exports)
    }

    /// Fills `files.is_barrel` and the tables about packages.
    pub fn write_packages(&self, db: &Connection) -> rusqlite::Result<()> {
        barrels::mark_barrels(db)?;
        packages::write_packages(db, &self.root)
    }

    pub fn write_cycles(&self, db: &Connection, exports: &ExportGraph) -> rusqlite::Result<()> {
        cycles::write_cycles(db, exports, |file| self.resolver.keeps_type_imports(file))
    }
}
