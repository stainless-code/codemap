//! What an import leads to, as far as it is certain.

use std::cell::{OnceCell, RefCell};
use std::rc::Rc;

use codemap_modules::{ImportKind, Modules, OwnPackage, package_name};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::ask::Ask;

/// The names that a file gives to whole modules: `import * as L from`,
/// `import L = require()` and `const L = require()`.
pub(crate) const NAMESPACES: &str = "(
  SELECT s.file_path, s.local_name, i.source, i.resolved_path
  FROM import_specifiers s JOIN imports i ON i.id = s.import_id
  WHERE s.kind = 'namespace'
  UNION ALL
  SELECT i.file_path, substr(j.value, 6), i.source, i.resolved_path
  FROM imports i, json_each(i.specifiers) j
  WHERE i.kind = 'require' AND j.value LIKE '* as %')";

/// A module that code may hold as an object.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Module {
    pub(crate) file: Option<Rc<str>>,
    /// The folder of a package of the project, if the file isn't certain to be
    /// its source.
    pub(crate) package: Option<Rc<str>>,
}

impl Module {
    pub(crate) fn file(path: &str) -> Self {
        Self { file: Some(path.into()), package: None }
    }

    /// It could be any module of the project.
    pub(crate) const fn is_unknown(&self) -> bool {
        self.file.is_none() && self.package.is_none()
    }
}

pub(crate) struct Lookup<'a> {
    pub(crate) ask: &'a Ask<'a>,
    modules: &'a Modules,
    indexed: RefCell<FxHashMap<Rc<str>, bool>>,
    packages: OnceCell<FxHashMap<String, OwnPackage>>,
}

impl<'a> Lookup<'a> {
    pub(crate) fn new(ask: &'a Ask<'a>, modules: &'a Modules) -> Self {
        Self { ask, modules, indexed: RefCell::default(), packages: OnceCell::new() }
    }

    /// Nothing for a library.
    pub(crate) fn resolve(&self, file: &str, specifier: &str) -> Option<Module> {
        let path = self.modules.resolve(file, specifier, ImportKind::Import);
        self.follow(file, specifier, path.as_deref())
    }

    /// `path` is where the import in `file` led to.
    pub(crate) fn follow(&self, file: &str, specifier: &str, path: Option<&str>) -> Option<Module> {
        let rest = specifier.strip_prefix("..").or_else(|| specifier.strip_prefix('.'));
        let is_relative = rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        let package = if is_relative { None } else { self.package_meant(file, specifier, path) };
        if let Some(path) = path.filter(|path| self.is_indexed(path)) {
            let is_in = |folder: &str| {
                folder == "." || path.strip_prefix(folder).is_some_and(|rest| rest.starts_with('/'))
            };
            let built = package.filter(|it| is_in(it.folder()) && it.is_not_source(path));
            return Some(Module {
                file: Some(path.into()),
                package: built.map(|it| it.folder().into()),
            });
        }
        if let Some(package) = package {
            return Some(self.source_of(&package, specifier));
        }
        let Some(path) = path else {
            let is_own = specifier.starts_with(['.', '#', '~', '/']) || specifier.starts_with("@/");
            return is_own.then(Module::default);
        };
        let is_library = path.split('/').any(|part| part == "node_modules");
        (!is_library).then(|| Module { file: None, package: self.package_of(path) })
    }

    pub(crate) fn package_of(&self, file: &str) -> Option<Rc<str>> {
        self.modules.packages_around(folder_of(file)).next().map(|it| it.folder().into())
    }

    fn package_meant(&self, file: &str, specifier: &str, path: Option<&str>) -> Option<OwnPackage> {
        let is_indexed = |path: &str| self.is_indexed(path);
        self.modules.package_meant_by(file, specifier, path, is_indexed).or_else(|| {
            self.packages.get_or_init(|| self.all_packages()).get(package_name(specifier)).cloned()
        })
    }

    /// The last one counts if two have the same name.
    fn all_packages(&self) -> FxHashMap<String, OwnPackage> {
        let mut folders = FxHashSet::default();
        let mut packages = FxHashMap::default();
        for path in self.ask.texts("SELECT path FROM files ORDER BY path", []) {
            let folder = folder_of(&path);
            if folders.insert(folder.to_owned()) {
                let around = self.modules.packages_around(folder);
                packages.extend(around.map(|package| (package.name().to_owned(), package)));
            }
        }
        packages
    }

    fn source_of(&self, package: &OwnPackage, specifier: &str) -> Module {
        let mut files = package.exported_files(specifier);
        files.retain(|file| self.is_indexed(file) && !package.is_not_source(file));
        files.sort_unstable();
        files.dedup();
        match files.as_slice() {
            [file] => Module::file(file),
            _ => Module { file: None, package: Some(package.folder().into()) },
        }
    }

    fn is_indexed(&self, path: &str) -> bool {
        if let Some(known) = self.indexed.borrow().get(path) {
            return *known;
        }
        let found = self.ask.has_file(path);
        self.indexed.borrow_mut().insert(path.into(), found);
        found
    }
}

fn folder_of(path: &str) -> &str {
    path.rsplit_once('/').map_or(".", |(folder, _)| folder)
}
