//! What one file in Python has to know about the others: whether a name in
//! `from package import name` is a module.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use codemap_db::rusqlite::{self, Connection};
use codemap_modules::{PythonModules, Target};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::changes::Changes;

/// For one run, because it remembers what it read. Several threads can ask it.
pub(crate) struct PythonProject {
    root: PathBuf,
    pub(crate) modules: Arc<PythonModules>,
    /// Names that a package gives to something else than its module of that name.
    taken: Mutex<FxHashMap<String, Arc<FxHashSet<String>>>>,
}

impl PythonProject {
    pub(crate) fn new(root: PathBuf, modules: Arc<PythonModules>) -> Self {
        Self { root, modules, taken: Mutex::default() }
    }

    pub(crate) fn seen_from<'a>(&'a self, path: &'a str) -> SeenFrom<'a> {
        SeenFrom { project: self, path }
    }

    fn brings_module(&self, path: &str, package: &str, name: &str) -> bool {
        let Some(package) = self.modules.package_with(path, package, name) else { return false };
        package.file.is_none_or(|file| !self.names_taken_in(&file).contains(name))
    }

    fn names_taken_in(&self, package: &str) -> Arc<FxHashSet<String>> {
        let known = || self.taken.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(names) = known().get(package) {
            return Arc::clone(names);
        }
        let source = codemap_disk::read(&self.root.join(package)).unwrap_or_default();
        let own = Target::File(package.to_owned());
        let is_own_module = |source: Option<String>| {
            source.is_some_and(|source| self.modules.find(package, &source) == own)
        };
        let names: FxHashSet<String> =
            codemap_python::names_of_module(&codemap_text::text_of(source))
                .into_iter()
                .filter_map(|(name, source)| (!is_own_module(source)).then_some(name))
                .collect();
        let names = Arc::new(names);
        known().insert(package.to_owned(), Arc::clone(&names));
        names
    }

    /// Files with the same text as before whose rows are other ones now, because
    /// a name in one of their imports has become a module, or no longer is one.
    /// Another commit can also lack a module that Git ignores, and that no index
    /// has. So all names are asked about.
    pub(crate) fn files_to_read_again(
        &self,
        db: &Connection,
        changes: &Changes,
        is_of_commit: bool,
    ) -> rusqlite::Result<Vec<String>> {
        let mut is_known = db.prepare_cached("SELECT 1 FROM files WHERE path = ?")?;
        let mut moved: FxHashSet<&str> = FxHashSet::default();
        // It can give any of its modules' names to something else.
        let mut has_package_changed = is_of_commit;
        for path in changes.paths() {
            let Some(module) = path.strip_suffix(".py").or_else(|| path.strip_suffix(".pyi"))
            else {
                continue;
            };
            let is_package = module.rsplit('/').next() == Some("__init__");
            let is_there = !changes.deleted.contains(path);
            has_package_changed |= is_package;
            if is_package || !is_there || !is_known.exists([path])? {
                moved.extend(module.split('/'));
            }
        }
        if moved.is_empty() && !is_of_commit {
            return Ok(Vec::new());
        }
        let read_already: FxHashSet<&String> = changes.paths().collect();
        let mut again: Vec<String> = Vec::new();
        let mut imports = db.prepare(
            "SELECT i.file_path, i.source, s.imported_name
             FROM files f CROSS JOIN imports i ON i.file_path = f.path
             JOIN import_specifiers s ON s.import_id = i.id
             WHERE f.language = ? ORDER BY i.file_path",
        )?;
        let mut rows = imports.query([codemap_python::LANGUAGE])?;
        while let Some(row) = rows.next()? {
            let (path, source) = (row.get_ref(0)?.as_str()?, row.get_ref(1)?.as_str()?);
            let name = row.get_ref(2)?.as_str()?;
            if again.last().is_some_and(|last| last == path) {
                continue;
            }
            let is_other = if name == "*" {
                let Some((package, name)) = split(source) else { continue };
                let first = source.split('.').next().unwrap_or_default();
                (is_of_commit || first.is_empty() || moved.contains(first))
                    && !self.brings_module(path, package, name)
            } else {
                (has_package_changed || moved.contains(name))
                    && self.brings_module(path, source, name)
            };
            if is_other && !read_already.contains(&path.to_owned()) {
                again.push(path.to_owned());
            }
        }
        Ok(again)
    }
}

/// `..a.b` is `b` in `..a`, and `..b` is `b` in `..`.
fn split(module: &str) -> Option<(&str, &str)> {
    let at = module.rfind('.')?;
    let (package, name) = (&module[..at], &module[at + 1..]);
    if name.is_empty() {
        return None;
    }
    let is_only_dots = package.bytes().all(|byte| byte == b'.');
    Some((if is_only_dots { &module[..=at] } else { package }, name))
}

pub(crate) struct SeenFrom<'a> {
    project: &'a PythonProject,
    path: &'a str,
}

impl codemap_python::Modules for SeenFrom<'_> {
    fn brings_module(&self, package: &str, name: &str) -> bool {
        self.project.brings_module(self.path, package, name)
    }

    fn is_test_file(&self) -> bool {
        self.project.modules.is_test_file(self.path)
    }
}

#[cfg(test)]
mod tests {
    use super::split;

    #[test]
    fn the_last_name_is_split_from_its_package() {
        assert_eq!(split("a.b.c"), Some(("a.b", "c")));
        assert_eq!(split("..a.b"), Some(("..a", "b")));
        assert_eq!(split("..b"), Some(("..", "b")));
        assert_eq!(split("."), None);
        assert_eq!(split("a"), None);
    }
}
