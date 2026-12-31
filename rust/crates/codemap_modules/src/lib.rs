//! Where imports lead, and what follows from that: packages, cycles, barrels.

mod barrels;
mod coverage;
mod cycles;
mod deno;
mod dependents;
mod disk_spelling;
mod disk_state;
mod door;
mod export_graph;
mod fingerprint;
mod framework_names;
mod given;
mod go;
mod gone;
mod import_folders;
mod imports;
mod inputs;
mod java;
mod json;
mod language;
mod libraries;
pub mod load_patterns;
mod loading_links;
mod manifest;
mod memo;
mod moved;
mod naming;
mod own_package;
mod own_packages;
mod own_source;
mod packages;
pub mod paths;
mod pattern;
mod python;
mod re_export_chains;
mod resolver;
mod rust;
mod specifier;
mod suffixes;
mod tsconfig;
mod unused_imports;
mod update;
mod version_range;
mod workspaces;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use codemap_db::set_meta;
pub use codemap_disk::Planned;
use codemap_text::js;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

pub use coverage::{BY_LANGUAGE, Coverage, ResolutionCoverage, SCRIPTS, most_frequent};
pub use deno::compared_fields;
pub use dependents::{Dependents, NamedImport, PackageDependents};
pub use export_graph::ExportGraph;
pub use fingerprint::{Boundary, ChurnSettings, Fingerprint, Rule, Settings};
pub use given::{followed_files, has_given_names, is_given_after_move, update_given};
pub use go::{GoModules, is_go_file};
pub use gone::{GonePaths, Loads};
pub use import_folders::ImportFolders;
pub use inputs::{
    Project, ResolverInputs, find_manifests_of, is_lockfile, is_read_by_name, tsconfigs_behind,
};
pub use java::JavaModules;
pub use language::{Earlier, GO, JAVA, Language, LanguageModules, PYTHON, Target};
pub use loading_links::{Brought, Link};
pub use moved::Moved;
pub use naming::{Example, Unnamed, split_ending, written_endings};
pub use own_package::OwnPackage;
pub use packages::{imported_name, is_manifest};
pub use python::{
    BuiltPackage, KeptImports, PackageOfModule, PythonModules, comes_with_python,
    find_kept_imports, folders_on_search_path,
};
pub use re_export_chains::write_re_export_chains;
pub use resolver::ImportKind;
pub use rust::{RUST, RustModules};
pub use specifier::{is_built_in, package_name};
pub use tsconfig::{Jsx, Tsconfig};
pub use update::{ModuleLinks, Moves, OtherCommit, Relinked, can_type_links_change};
pub use workspaces::workspace_folders;

/// The modules of one project, for one run: it remembers what it read from the
/// disk, so the next run needs a new one.
pub struct Modules {
    root: PathBuf,
    resolver: resolver::Resolver,
    libraries: libraries::Libraries,
    planned: Option<Arc<Planned>>,
}

impl Modules {
    pub fn new(root: &Path, tsconfig: Tsconfig) -> Self {
        Self::of_commit(root, tsconfig, &[])
    }

    /// For a commit that was written into the folder `root`.
    pub fn of_commit(root: &Path, tsconfig: Tsconfig, moved: &[Moved]) -> Self {
        let root = paths::real_path(root);
        Self {
            resolver: resolver::Resolver::new(&root, tsconfig, moved),
            libraries: libraries::Libraries::new(&root),
            planned: None,
            root,
        }
    }

    /// As if a move had been made already. Only [`Self::resolve`],
    /// [`Self::name_like`] and [`Self::package_folder`] know about it.
    pub fn after_move(root: &Path, tsconfig: Tsconfig, planned: Planned) -> Self {
        let planned = Arc::new(planned);
        Self { planned: Some(Arc::clone(&planned)), ..planned.look(|| Self::new(root, tsconfig)) }
    }

    fn look<T>(&self, look: impl FnOnce() -> T) -> T {
        match &self.planned {
            Some(planned) => planned.look(look),
            None => look(),
        }
    }

    /// Also follows the imports of files in this language.
    #[must_use]
    pub fn with_language(mut self, modules: Arc<dyn LanguageModules>) -> Self {
        self.resolver.languages.push(modules);
        self
    }

    /// The real path of the project.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The file that an import in `file` leads to. Both are relative to the project.
    pub fn resolve(&self, file: &str, specifier: &str, kind: ImportKind) -> Option<String> {
        self.look(|| self.resolver.resolve(file, specifier, kind))
    }

    /// The folder of the nearest `package.json` above a file.
    pub fn package_folder(&self, file: &str) -> Option<String> {
        self.look(|| {
            let package = self.resolver.packages().nearest_manifest(paths::folder_of(file))?;
            Some(package.folder.clone())
        })
    }

    /// The package that an import names, if a `package.json` around the file has it
    /// as a dependency.
    pub fn declared_package<'a>(&self, file: &str, specifier: &'a str) -> Option<&'a str> {
        let name = package_name(specifier);
        let is_known = specifier::is_package(specifier)
            && self.look(|| self.resolver.packages().knows(paths::folder_of(file), name));
        is_known.then_some(name)
    }

    /// Whether `module`, as a file names it, would have been in the file `gone`, or
    /// below the folder `gone`. JavaScript has [`GonePaths`] for that.
    pub fn module_was_in(&self, file: &str, module: &str, gone: &str) -> bool {
        let modules = self.resolver.language_of(file);
        modules.is_some_and(|modules| modules.could_be_in(file, module, gone))
    }

    /// The folders where the full name of a module begins for this file, the first
    /// one first.
    pub fn module_starts(&self, file: &str) -> Vec<String> {
        self.resolver.language_of(file).map_or_else(Vec::new, |modules| modules.starts(file))
    }

    /// Whether `name`, such as `app.tasks.send` or `app.tasks:Send`, would have
    /// been in the file `gone`.
    pub fn name_was_in(&self, file: &str, name: &str, gone: &str) -> bool {
        modules_in(name).any(|module| self.module_was_in(file, module, gone))
    }

    /// Whether an import that leads to no file belongs to a library.
    pub fn is_library(&self, file: &str, specifier: &str) -> bool {
        match self.resolver.target_in_language(file, specifier) {
            Some(target) => matches!(target, Target::Package | Target::StandardLibrary),
            None => self.libraries.has(&self.resolver, file, specifier),
        }
    }

    /// Whether `paths` of a tsconfig lead an import into the project, also if no
    /// file is there.
    pub fn has_alias_into_project(&self, file: &str, specifier: &str) -> bool {
        self.resolver.tsconfigs().has_alias_into_project(&self.root.join(file), specifier)
    }

    /// What the tsconfigs of these files extend or refer to, if it is missing.
    pub fn missing_tsconfigs(&self, files: &[&str]) -> Vec<String> {
        let files = files.iter().map(|file| self.root.join(file));
        let missing = self.resolver.tsconfigs().missing_inputs_for(files);
        let mut missing: Vec<_> =
            missing.iter().map(|path| paths::relative(&self.root, path)).collect();
        missing.sort_unstable_by(|a, b| js::compare(a, b));
        missing
    }

    /// How JSX in a file is compiled.
    pub fn jsx_for(&self, file: &str) -> Jsx {
        self.resolver.tsconfigs().jsx_for(&self.root.join(file))
    }

    /// `noUnusedLocals` of a tsconfig: a name that nothing uses is an error.
    pub fn refuses_unused_locals(&self, file: &str) -> bool {
        self.resolver.tsconfigs().refuses_unused_locals(&self.root.join(file))
    }

    /// Fills `resolved_path` of `imports`, `exports` and `dynamic_imports`, and
    /// the table `dependencies`.
    pub fn resolve_imports(&self, db: &Connection) -> rusqlite::Result<()> {
        imports::resolve_imports(db, &self.resolver, None)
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
        barrels::mark_barrels(db, None)?;
        packages::write_packages(db, &self.root)
    }

    pub fn write_cycles(&self, db: &Connection, exports: &ExportGraph) -> rusqlite::Result<()> {
        cycles::write_cycles(db, exports, |file| self.resolver.keeps_type_imports(file))
    }

    /// Those of `links` that only bring types: nothing of them is left when the
    /// program runs.
    pub fn type_links(
        &self,
        db: &Connection,
        links: &FxHashSet<Link>,
    ) -> rusqlite::Result<FxHashSet<Link>> {
        let exports = loading_links::exports_behind(db, links)?;
        // `emitDecoratorMetadata` writes a type of an argument into the program, and
        // a tool that sees one file at a time can't know that it is only a type.
        let decorated = loading_links::decorated_files(db)?;
        let keeps = |file: &str| decorated.contains(file) || self.resolver.keeps_type_imports(file);
        let loading = loading_links::loading_links(db, &exports, links, false, keeps)?;
        let mut left: FxHashSet<Link> = links.difference(&loading).cloned().collect();
        let importers = || left.iter().map(|(importer, _)| importer.as_str());
        let stated = loading_links::stated_links(db, importers())?;
        let lazy = loading_links::lazy_links(db, importers())?;
        let passed_on = loading_links::passed_on_links(db, importers())?;
        left.retain(|link| {
            stated.contains(link) && !lazy.contains(link) && !passed_on.contains(link)
        });
        Ok(left)
    }

    /// Without such a language, `meta` stays as it is.
    fn store_what_sources_say(&self, db: &Connection) -> rusqlite::Result<BTreeMap<&str, String>> {
        let said = self.resolver.learn(db)?;
        if said.is_empty() {
            db.execute("DELETE FROM meta WHERE key = ?", [SAID_BY_SOURCES])?;
        } else {
            set_meta(db, SAID_BY_SOURCES, &serde_json::json!(said).to_string())?;
        }
        Ok(said)
    }

    /// Fills `resolution_coverage`, `import_folders`, `tsconfig_files` and
    /// `tracked_manifests` in `meta`, and returns the first, to be shown.
    /// `listed_at` is when the run began to list the files, in milliseconds
    /// since 1970: a folder that changed later is looked at again.
    pub fn write_meta(
        &self,
        db: &Connection,
        inputs: &ResolverInputs,
        listed_at: i64,
    ) -> rusqlite::Result<Coverage> {
        let files = db
            .prepare("SELECT path FROM files ORDER BY rowid")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        let mut folders = ImportFolders::default();
        folders.follow(db, &self.resolver, &files, &[], listed_at)?;
        folders.store(db)?;
        self.write_meta_of_commit(db, inputs)
    }

    /// The same without `import_folders`, which only an update reads. The index
    /// of a commit never gets one.
    pub fn write_meta_of_commit(
        &self,
        db: &Connection,
        inputs: &ResolverInputs,
    ) -> rusqlite::Result<Coverage> {
        let coverage = Coverage::count(db, &self.resolver, &self.libraries)?;
        self.store_what_sources_say(db)?;
        store_inputs(db, inputs)?;
        Ok(coverage)
    }
}

/// Has an entry in `meta` for each language whose sources say something about
/// modules.
const SAID_BY_SOURCES: &str = "modules_said_by_sources";

fn store_inputs(db: &Connection, inputs: &ResolverInputs) -> rusqlite::Result<()> {
    let list = |paths: &[String]| serde_json::Value::from(paths).to_string();
    set_meta(db, "tsconfig_files", &list(&inputs.tsconfig_files))?;
    set_meta(db, "tracked_manifests", &list(&inputs.tracked_manifests))
}

/// `a.b.c`, `a.b` and `a` of `a.b.c:d`, which can each be a module in Python.
pub fn modules_in(name: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(name.split(':').next(), |name| Some(name.rsplit_once('.')?.0))
}
