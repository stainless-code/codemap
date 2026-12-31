//! What the files of a project have to know about each other while they are read, for
//! each language beside JavaScript that the config asks for.

use std::sync::Arc;

use codemap_crates::Crates;
use codemap_db::rusqlite::{self, Connection};
use codemap_modules::{
    ExportGraph, GO, GoModules, JavaModules, Language, Modules, PYTHON, PythonModules, RUST,
    RustModules,
};
use codemap_names::{RustBefore, link_rust};
use codemap_project::Config;

use crate::changes::Changes;
use crate::go::GoProject;
use crate::python::PythonProject;

/// For one run. A copy knows the same.
#[derive(Clone, Default)]
pub(crate) struct Projects {
    pub(crate) python: Option<Arc<PythonProject>>,
    pub(crate) go: Option<Arc<GoProject>>,
    pub(crate) rust: Option<Arc<RustModules>>,
    java: Option<Arc<JavaModules>>,
}

impl Projects {
    /// `manifests` gives those of a language, and may have to look for them.
    pub(crate) fn new(
        config: &Config,
        manifests: impl Fn(&'static Language) -> Vec<String>,
    ) -> Self {
        let root = &config.root;
        let python = config.languages.python.then(|| {
            let modules = Arc::new(PythonModules::new(root, &manifests(&PYTHON)));
            Arc::new(PythonProject::new(root.clone(), modules))
        });
        let go = config.languages.go.then(|| {
            let modules = Arc::new(GoModules::new(root, &manifests(&GO)));
            Arc::new(GoProject::new(root.clone(), modules))
        });
        let rust =
            config.languages.rust.then(|| Arc::new(RustModules::new(root, &manifests(&RUST))));
        let java = config.languages.more.then(Arc::default);
        Self { python, go, rust, java }
    }

    /// Once the imports are resolved.
    pub(crate) fn crates(&self) -> Option<&Crates> {
        Some(&**self.rust.as_ref()?.crates()?)
    }

    /// Links the names of Rust in all files, or in these, once the lookup indexes are
    /// there. The names decide which file needs which, and that decides the circles.
    pub(crate) fn link_rust(
        &self,
        db: &Connection,
        modules: &Modules,
        files: Option<&[String]>,
    ) -> rusqlite::Result<()> {
        if let Some(crates) = self.crates()
            && link_rust(db, crates, files)?
        {
            db.execute("DELETE FROM module_cycles", [])?;
            modules.write_cycles(db, &ExportGraph::load(db)?)?;
        }
        Ok(())
    }

    /// So that the imports of these languages are followed, too.
    pub(crate) fn known_to(&self, mut modules: Modules) -> Modules {
        if let Some(python) = &self.python {
            modules = modules.with_language(Arc::clone(&python.modules) as _);
        }
        if let Some(go) = &self.go {
            modules = modules.with_language(Arc::clone(&go.modules) as _);
        }
        if let Some(rust) = &self.rust {
            modules = modules.with_language(Arc::clone(rust) as _);
        }
        if let Some(java) = &self.java {
            modules = modules.with_language(Arc::clone(java) as _);
        }
        modules
    }

    /// The same for what an edit concerns, or for all without a `before`. `relinked` have
    /// imports that lead elsewhere now.
    pub(crate) fn link_rust_again(
        &self,
        db: &Connection,
        modules: &Modules,
        before: Option<RustBefore>,
        relinked: &[String],
    ) -> rusqlite::Result<()> {
        let is_idle = before.as_ref().is_some_and(RustBefore::is_empty) && relinked.is_empty();
        if self.rust.is_none() || is_idle {
            return Ok(());
        }
        let files = before.map(|before| before.reached(db, relinked)).transpose()?.flatten();
        self.link_rust(db, modules, files.as_deref())
    }

    /// Files with the same text as before whose rows are other ones now.
    pub(crate) fn files_to_read_again(
        &self,
        db: &Connection,
        changes: &Changes,
        is_of_commit: bool,
    ) -> rusqlite::Result<Vec<String>> {
        let mut again = Vec::new();
        if let Some(python) = &self.python {
            again.extend(python.files_to_read_again(db, changes, is_of_commit)?);
        }
        if let Some(go) = &self.go {
            again.extend(go.files_to_read_again(db, changes)?);
        }
        Ok(again)
    }
}
