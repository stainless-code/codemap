//! Which file an import of Python leads to.
//!
//! It searches like Python itself: a package goes before a module, a module
//! before a folder, and folders of one name without an `__init__.py` are one
//! package. What Python only knows when it runs, the list of folders where it
//! begins, comes from the manifests and from the places of the files. No Python
//! is started, and no environment is read.

mod linted;
mod roots;
mod standard_library;

use std::path::{Path, PathBuf};
use std::sync::{Arc, PoisonError, RwLock};

use codemap_disk::{Kind, is_dir};
use rustc_hash::FxHashMap;

use crate::memo::SharedMemo;
use crate::paths::name_of;
pub use linted::{KeptImports, find_kept_imports};
pub use roots::BuiltPackage;
use roots::Roots;
pub(crate) use roots::what_counts;
use standard_library::{is_loaded_first, is_standard};

/// Folders beside a package that a build leaves out unless a manifest names them.
/// <https://setuptools.pypa.io/en/latest/userguide/package_discovery.html#flat-layout>
const NOT_BUILT: [&str; 28] = [
    "benchmark",
    "benchmarks",
    "bin",
    "build",
    "changelog",
    "ci",
    "debian",
    "doc",
    "docs",
    "documentation",
    "example",
    "examples",
    "exercises",
    "fabfile",
    "htmlcov",
    "manpages",
    "news",
    "newsfragments",
    "python",
    "scripts",
    "site_scons",
    "tasks",
    "test",
    "tests",
    "tools",
    "unit_test",
    "util",
    "utils",
];

fn is_test(name: &str) -> bool {
    name == "conftest.py" || name.starts_with("test_") || name.ends_with("_test.py")
}

/// Whether a name such as `os.path` belongs to Python itself.
pub fn comes_with_python(module: &str) -> bool {
    is_standard(module.split('.').next().unwrap_or(module))
}

/// Where an import leads.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// Of the project, relative to its root.
    File(String),
    /// A package without an `__init__.py`: it has no code of its own.
    Folder,
    StandardLibrary,
    /// Nothing in the project has the name, so it is installed.
    Package,
    /// It should be in the project, and isn't there.
    Missing,
}

/// The modules of a project in Python. It remembers what it read from the disk,
/// so each run needs a new one. Several threads can ask it.
pub struct PythonModules {
    root: PathBuf,
    roots: Roots,
    folders: SharedMemo<String, Arc<Names>>,
    starts: SharedMemo<String, Arc<[Start]>>,
    /// Folders that a file adds to `sys.path`.
    added: RwLock<FxHashMap<String, Vec<String>>>,
}

/// A folder where Python begins to look.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Start {
    folder: String,
    /// It goes before the standard library.
    is_first: bool,
}

/// What a folder holds, and whether it is a folder itself.
type Names = FxHashMap<String, bool>;

/// What has a name in some folders.
enum Found {
    Module(String),
    Package {
        file: String,
        folder: String,
    },
    /// Without an `__init__.py`. There may be one for type checkers.
    Folders {
        folders: Vec<String>,
        stub: Option<String>,
    },
}

impl Found {
    /// The one with its code.
    fn into_file(self) -> Option<String> {
        match self {
            Self::Module(file) | Self::Package { file, .. } => Some(file),
            Self::Folders { stub, .. } => stub,
        }
    }
}

/// A package that has a module with a certain name.
pub struct PackageOfModule {
    /// Its own file, which may give the name to something else. None for a
    /// folder without code.
    pub file: Option<String>,
}

impl PythonModules {
    /// `manifests` are all files that `codemap_text::is_python_manifest` takes.
    pub fn new(root: &Path, manifests: &[String]) -> Self {
        let root = crate::paths::real_path(root);
        Self {
            roots: Roots::read(&root, manifests),
            root,
            folders: SharedMemo::default(),
            starts: SharedMemo::default(),
            added: RwLock::default(),
        }
    }

    /// The folders that files add to `sys.path`, as far as somebody has read them.
    pub fn add_folders(&self, added: FxHashMap<String, Vec<String>>) {
        *self.added.write().unwrap_or_else(PoisonError::into_inner) = added;
    }

    /// What the file itself adds, and what pytest runs before it.
    fn added_for(&self, file: &str) -> Vec<String> {
        let added = self.added.read().unwrap_or_else(PoisonError::into_inner);
        if added.is_empty() {
            return Vec::new();
        }
        let above = file.match_indices('/').map(|(at, _)| &file[..=at]).chain([""]);
        let settings = above.map(|folder| format!("{folder}conftest.py"));
        let files = std::iter::once(file.to_owned()).chain(settings);
        let folders = files.filter_map(|file| added.get(&file)).flatten().cloned().collect();
        drop(added);
        folders
    }

    /// Where `module` leads in this file: `a.b`, or `..a` with the dots.
    /// Or a file by its place, `/tools/run.py` from the root.
    pub fn find(&self, file: &str, module: &str) -> Target {
        if let Some(path) = module.strip_prefix('/') {
            let is_there = self.file_in(around(path), name_of(path)).is_some();
            return if is_there { Target::File(path.to_owned()) } else { Target::Missing };
        }
        match self.found(file, module) {
            Ok(found) => found.into_file().map_or(Target::Folder, Target::File),
            Err(target) => target,
        }
    }

    fn found(&self, file: &str, module: &str) -> Result<Found, Target> {
        if module.starts_with('/') {
            return Err(Target::Missing);
        }
        let name = module.trim_start_matches('.');
        let dots = module.len() - name.len();
        let mut names = name.split('.').filter(|name| !name.is_empty());
        let found = if dots == 0 {
            let first = names.next().ok_or(Target::Missing)?;
            let found = self.find_first(file, first, None)?;
            // `shop/shop.py` beside a script, and `shop.cart` in the package `shop`:
            // a module holds no others.
            if let Found::Module(module) = &found
                && names.clone().next().is_some()
                && let Ok(other) = self.find_first(file, first, Some(around(module)))
            {
                other
            } else {
                found
            }
        } else {
            let mut folder = around(file);
            for _ in 1..dots {
                if folder.is_empty() {
                    return Err(Target::Missing);
                }
                folder = around(folder);
            }
            self.package_in(folder.to_owned())
        };
        names.try_fold(found, |found, name| self.child(&found, name).ok_or(Target::Missing))
    }

    /// Whether a file would be the module if it were there.
    pub(crate) fn could_be_in(&self, file: &str, module: &str, path: &str) -> bool {
        if let Some(place) = module.strip_prefix('/') {
            return place == path;
        }
        let name = module.trim_start_matches('.');
        let dots = module.len() - name.len();
        let place = name.replace('.', "/");
        let is_there = |start: &str| {
            let stem = if place.is_empty() { start.to_owned() } else { below(start, &place) };
            let rest = path.strip_prefix(&*stem);
            rest.is_some_and(|rest| {
                matches!(rest, "" | ".py" | ".pyi" | "/__init__.py" | "/__init__.pyi")
            }) || stem.strip_prefix(path).is_some_and(|rest| rest.starts_with('/'))
        };
        if dots == 0 {
            return self.starts_of(file).iter().any(|start| is_there(&start.folder));
        }
        let above =
            (0..dots).try_fold(file, |folder, _| (!folder.is_empty()).then(|| around(folder)));
        above.is_some_and(is_there)
    }

    /// The package that brings this file to those who install it.
    pub fn package_with_file(&self, file: &str) -> Option<&BuiltPackage> {
        let folder = around(file);
        // Some projects bring their tests along, but nobody imports those.
        if is_test(name_of(file)) || folder.split('/').any(|part| part == "tests") {
            return None;
        }
        if let Some(source) = self.roots.sources_around(folder) {
            return self.roots.built_from(source);
        }
        // Below a package, a folder without an `__init__.py` can be imported too.
        let (mut top, mut outermost, mut above) = (folder, None, folder);
        while !above.is_empty() {
            if self.is_package(above) {
                (top, outermost) = (around(above), Some(name_of(above)));
            }
            above = around(above);
        }
        // `package_dir={"shop": "."}`: the root is the package.
        if outermost.is_none() && self.is_package("") {
            return self.roots.built_from("");
        }
        let package = self.roots.built_from(top)?;
        let has_name = |name: &str| {
            package.name.as_deref().is_some_and(|own| own.replace(['-', '.'], "_") == name)
        };
        match outermost {
            Some(name) => !NOT_BUILT.contains(&name) || has_name(name),
            // A package can be a single file.
            None => has_name(name_of(file).trim_end_matches(".py")),
        }
        .then_some(package)
    }

    /// Where a new file could change an answer that leads to no file.
    pub(crate) fn folders_of(&self, file: &str, module: &str) -> Vec<String> {
        if let Some(path) = module.strip_prefix('/') {
            return vec![around(path).to_owned()];
        }
        let mut folders: Vec<String> = Vec::new();
        if !module.starts_with('.') {
            folders.extend(self.starts_of(file).iter().map(|start| start.folder.clone()));
            folders.extend(self.added_for(file));
        }
        let ends = module.match_indices('.').map(|(at, _)| &module[..at]);
        for package in ends.chain([module]).filter(|package| !package.is_empty()) {
            match self.found(file, package) {
                Ok(Found::Package { folder, .. }) => folders.push(folder),
                Ok(Found::Folders { folders: all, .. }) => folders.extend(all),
                _ => {}
            }
        }
        folders
    }

    /// The folders where a full name begins in this file, the first one first.
    pub fn starts(&self, file: &str) -> Vec<String> {
        let starts = self.starts_of(file);
        self.added_for(file).into_iter().chain(starts.iter().map(|it| it.folder.clone())).collect()
    }

    /// The folder of sources that holds a file, such as `src`. Whoever installs the
    /// project has no name for that folder itself.
    pub fn sources_around(&self, file: &str) -> Option<&str> {
        self.roots.sources_around(around(file))
    }

    fn child(&self, package: &Found, name: &str) -> Option<Found> {
        match package {
            Found::Module(_) => None,
            Found::Package { folder, .. } => self.find_in(std::iter::once(&**folder), name),
            Found::Folders { folders, .. } => {
                self.find_in(folders.iter().map(String::as_str), name)
            }
        }
    }

    /// The package that a file calls `package`, if it has a module `name`.
    pub fn package_with(&self, file: &str, package: &str, name: &str) -> Option<PackageOfModule> {
        let package = self.found(file, package).ok()?;
        self.child(&package, name)?;
        Some(PackageOfModule { file: package.into_file() })
    }

    /// The first part of a full name, or what it is if the project has none.
    /// Nobody looks in the folder `except`.
    fn find_first(&self, file: &str, name: &str, except: Option<&str>) -> Result<Found, Target> {
        let is_library = is_standard(name);
        if is_library && is_loaded_first(name) {
            return Err(Target::StandardLibrary);
        }
        let is_asked = |folder: &&str| except != Some(*folder);
        let added = self.added_for(file);
        let added = added.iter().map(String::as_str).filter(is_asked);
        if let Some(found) = self.find_in(added, name)
            && !(is_library && matches!(found, Found::Folders { .. }))
        {
            return Ok(found);
        }
        let starts = self.starts_of(file);
        let folders =
            starts.iter().filter(|start| start.is_first || !is_library).map(|start| &*start.folder);
        let found = self.find_in(folders.filter(is_asked), name).or_else(|| {
            let folder = self.roots.folder_of_renamed(name)?;
            Some(self.package_in(folder.to_owned()))
        });
        match found {
            // The library goes before a folder without code.
            Some(Found::Folders { .. }) | None if is_library => Err(Target::StandardLibrary),
            found => found.ok_or(Target::Package),
        }
    }

    /// The first package or module of that name, or else all folders.
    fn find_in<'a>(&self, places: impl Iterator<Item = &'a str>, name: &str) -> Option<Found> {
        let mut folders = Vec::new();
        let mut stub = None;
        for place in places {
            let names = self.names_in(place);
            let is_folder = names.get(name) == Some(&true);
            let folder = below(place, name);
            if is_folder && let Found::Package { file, folder } = self.package_in(folder.clone()) {
                return Some(Found::Package { file, folder });
            }
            for ending in [".py", ".pyi"] {
                let file = format!("{name}{ending}");
                if names.get(&file) == Some(&false) {
                    let file = below(place, &file);
                    if ending == ".py" {
                        return Some(Found::Module(file));
                    }
                    stub.get_or_insert(file);
                }
            }
            if is_folder {
                folders.push(folder);
            }
        }
        if folders.is_empty() {
            return stub.map(Found::Module);
        }
        let stub = folders.iter().find_map(|folder| self.file_in(folder, "__init__.pyi"));
        Some(Found::Folders { folders, stub })
    }

    fn package_in(&self, folder: String) -> Found {
        if let Some(file) = self.file_in(&folder, "__init__.py") {
            return Found::Package { file, folder };
        }
        let stub = self.file_in(&folder, "__init__.pyi");
        Found::Folders { folders: vec![folder], stub }
    }

    fn file_in(&self, folder: &str, name: &str) -> Option<String> {
        (self.names_in(folder).get(name) == Some(&false)).then(|| below(folder, name))
    }

    fn names_in(&self, folder: &str) -> Arc<Names> {
        self.folders.get(folder, || {
            let place = self.root.join(folder);
            let entries = codemap_disk::entries(&place).into_iter().map(|(name, kind)| {
                let is_link = kind == Kind::Link;
                let is_folder = kind == Kind::Folder || is_link && is_dir(&place.join(&name));
                (name, is_folder)
            });
            Arc::new(entries.collect())
        })
    }

    fn is_package(&self, folder: &str) -> bool {
        self.file_in(folder, "__init__.py").is_some()
            || self.file_in(folder, "__init__.pyi").is_some()
    }

    /// The folders where Python looks for a full name, the first one first.
    fn starts_of(&self, file: &str) -> Arc<[Start]> {
        let folder = around(file);
        self.starts.get(folder, || self.find_starts(folder).into())
    }

    fn find_starts(&self, folder: &str) -> Vec<Start> {
        let mut starts: Vec<Start> = Vec::new();
        let mut add = |folder: &str, is_first: bool| {
            if !starts.iter().any(|start| start.folder == folder) {
                starts.push(Start { folder: folder.to_owned(), is_first });
            }
        };
        let source = self.roots.sources_around(folder);
        if let Some(source) = source {
            // Its packages are installed, also while somebody works on them.
            add(source, false);
        } else {
            let mut top = folder;
            while !top.is_empty() && self.is_package(top) {
                top = around(top);
            }
            add(top, true);
        }
        for root in self.roots.nearest_first(folder) {
            add(root, false);
        }
        add("", false);
        if source.is_some() && !self.is_package(folder) {
            // Of a script that somebody starts where it is.
            add(folder, false);
        }
        // `server/server.py` is started, and `server/utils/run.py` imports `utils.engine`.
        // Nobody starts a file in a package that way, and below `src` a folder without an
        // `__init__.py` is a package as well.
        let mut above = if source.is_none() { folder } else { "" };
        while !above.is_empty() {
            if !self.is_package(above) {
                add(above, false);
            }
            above = around(above);
        }
        starts
    }
}

/// By its name: a script without an ending is Python here, because no file of
/// another language with imports has none.
pub(crate) fn is_python(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rsplit_once('.') {
        Some((stem, ending)) if !stem.is_empty() => {
            ending.eq_ignore_ascii_case("py") || ending.eq_ignore_ascii_case("pyi")
        }
        _ => true,
    }
}

/// The folder around a file or a folder, `""` for the root.
fn around(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

fn below(folder: &str, name: &str) -> String {
    if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") }
}
