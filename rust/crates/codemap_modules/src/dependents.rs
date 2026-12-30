//! Files that import a package of the project by its name, but don't lead to
//! its source: the import ends at a build, or nowhere. A change in the package
//! can concern all of them.

use std::borrow::Cow;
use std::path::Path;
use std::rc::Rc;

use codemap_text::js;
use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::Value;

use crate::json::texts;
use crate::manifest::{Manifest, entry_of, replace_stars};
use crate::memo::Memo;
use crate::own_package::OwnPackage;
use crate::own_packages::is_declaration;
use crate::paths::{ends_with_one, folder_of, folders_up_from, is_in_folder, join, relative};
use crate::specifier::package_name;
use crate::{ImportKind, Modules};

const TYPESCRIPT: [&str; 4] = [".ts", ".tsx", ".mts", ".cts"];
const JAVASCRIPT: [&str; 6] = [".js", ".jsx", ".cjs", ".cjsx", ".mjs", ".mjsx"];

/// Those who import the same entry of a package.
pub struct Dependents {
    /// The files or folders that the entry is certainly made of.
    sources: Vec<String>,
    /// Each file, and the import that says so: `@app/core (src/a.ts)`.
    pub importers: IndexMap<String, String>,
}

/// An import by the name of a package, or through an alias.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NamedImport {
    pub file: String,
    pub specifier: String,
    pub is_type_only: bool,
}

struct ReadImport {
    import: NamedImport,
    leads_to: LeadsTo,
}

enum LeadsTo {
    File(String),
    /// Certainly to no file.
    Nothing,
    /// The index doesn't say where a re-export leads outside of it. Looking on
    /// the disk takes time, and most of them name a library.
    NotLookedUp,
}

pub struct PackageDependents<'a> {
    modules: &'a Modules,
    project_files: FxHashSet<String>,
    /// By the name of the package.
    imports: FxHashMap<String, Vec<ReadImport>>,
    known: Memo<String, Rc<[Rc<Dependents>]>>,
}

const IMPORTS: &str = "
    SELECT file_path, source, resolved_path, 0, is_type_only FROM imports
    UNION ALL
    SELECT file_path, re_export_source, re_export_resolved_path, 1, 0
    FROM exports WHERE re_export_source IS NOT NULL
    UNION ALL
    SELECT file_path, source_text, resolved_path, 0, 0
    FROM dynamic_imports WHERE source_kind = 'literal' AND source_text IS NOT NULL";

impl<'a> PackageDependents<'a> {
    pub fn read(modules: &'a Modules, db: &Connection) -> rusqlite::Result<Self> {
        let project_files = db
            .prepare("SELECT path FROM files")?
            .query_map([], |row| row.get(0))?
            .collect::<Result<_, _>>()?;
        Self::read_part(modules, db, project_files)
    }

    /// For an index of a part of the project. `project_files` are all of them.
    pub fn read_part(
        modules: &'a Modules,
        db: &Connection,
        project_files: FxHashSet<String>,
    ) -> rusqlite::Result<Self> {
        let mut imports = Vec::new();
        let mut statement = db.prepare(IMPORTS)?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            let specifier = row.get_ref(1)?.as_str()?;
            if specifier.starts_with('.') {
                continue;
            }
            let file: String = row.get(0)?;
            let leads_to = match row.get(2)? {
                Some(path) => LeadsTo::File(path),
                None if row.get(3)? => LeadsTo::NotLookedUp,
                None => LeadsTo::Nothing,
            };
            let import =
                NamedImport { file, specifier: specifier.to_owned(), is_type_only: row.get(4)? };
            imports.push(ReadImport { import, leads_to });
        }
        Ok(Self::of(modules, project_files, imports))
    }

    /// Without an index: each import with the file that it leads to.
    pub fn new(
        modules: &'a Modules,
        project_files: FxHashSet<String>,
        imports: impl IntoIterator<Item = (NamedImport, Option<String>)>,
    ) -> Self {
        let read = |(import, path): (NamedImport, Option<String>)| ReadImport {
            import,
            leads_to: path.map_or(LeadsTo::Nothing, LeadsTo::File),
        };
        Self::of(modules, project_files, imports.into_iter().map(read))
    }

    fn of(
        modules: &'a Modules,
        project_files: FxHashSet<String>,
        read: impl IntoIterator<Item = ReadImport>,
    ) -> Self {
        let mut imports: FxHashMap<String, Vec<ReadImport>> = FxHashMap::default();
        for read in read {
            let package = package_name(&read.import.specifier).to_owned();
            imports.entry(package).or_default().push(read);
        }
        Self { modules, project_files, imports, known: Memo::default() }
    }

    /// Those that a change of `file` can concern.
    pub fn of_file(&self, file: &str) -> Vec<Rc<Dependents>> {
        let folder = folder_of(file);
        let packages: Vec<_> = self.modules.packages_around(folder).collect();
        let Some(home) = packages.first() else { return Vec::new() };
        let is_concerned = |group: &Rc<Dependents>| {
            group.sources.iter().any(|source| {
                is_in_folder(source, file)
                    && self.innermost(source).is_some_and(|inner| inner.folder() == home.folder())
            })
        };
        let groups = packages.iter().flat_map(|package| self.of_package(package).to_vec());
        groups.filter(is_concerned).collect()
    }

    /// All imports that could lead to code of a package of the project, but
    /// don't.
    pub fn unfollowed(&self) -> Vec<&NamedImport> {
        let mut folders: Vec<&str> =
            self.project_files.iter().map(|file| folder_of(file)).collect();
        folders.sort_unstable();
        folders.dedup();
        let mut seen = FxHashSet::default();
        let mut unfollowed = Vec::new();
        for package in folders.into_iter().flat_map(|folder| self.modules.packages_around(folder)) {
            if seen.insert(package.folder().to_owned()) {
                let open = self.open_imports(&package).filter(|import| self.can_use_code(import));
                unfollowed.extend(open.map(|read| &read.import));
            }
        }
        unfollowed
    }

    fn target_of<'i>(&self, read: &'i ReadImport) -> Option<Cow<'i, str>> {
        let ReadImport { import, leads_to } = read;
        match leads_to {
            LeadsTo::File(path) => Some(Cow::Borrowed(path)),
            LeadsTo::Nothing => None,
            LeadsTo::NotLookedUp => self
                .modules
                .resolve(&import.file, &import.specifier, ImportKind::Import)
                .map(Cow::Owned),
        }
    }

    fn can_use_code(&self, read: &ReadImport) -> bool {
        let ending = read.import.specifier.rsplit_once('.').map_or("", |(_, ending)| ending);
        let is_declared =
            |path: Cow<str>| is_declaration(&path) && self.project_files.contains(&*path);
        !ending.eq_ignore_ascii_case("css")
            && ending != "json"
            && !self.target_of(read).is_some_and(is_declared)
    }

    fn open_imports(&self, package: &OwnPackage) -> impl Iterator<Item = &ReadImport> {
        let build = Build::of(self, package);
        let named = self.imports.get(package.name()).map_or(&[][..], Vec::as_slice);
        named.iter().filter(move |import| self.is_open(package, import, &build))
    }

    /// The `package.json` around `file` that nobody can read, up to the project.
    pub fn unreadable_around(&self, file: &str) -> Vec<String> {
        let packages = self.modules.resolver.packages();
        let folders = folders_up_from(folder_of(file)).take_while(|folder| *folder != "/");
        let unreadable = folders.filter(|folder| packages.is_unreadable(folder));
        unreadable.map(|folder| join(folder, "package.json")).collect()
    }

    fn innermost(&self, folder: &str) -> Option<OwnPackage> {
        self.modules.packages_around(folder).next()
    }

    fn of_package(&self, package: &OwnPackage) -> Rc<[Rc<Dependents>]> {
        self.known.get(package.folder(), || {
            let mut groups: IndexMap<Vec<String>, IndexMap<String, String>> = IndexMap::new();
            let mut sources_of: FxHashMap<&str, Vec<String>> = FxHashMap::default();
            for ReadImport { import, .. } in self.open_imports(package) {
                let sources = sources_of
                    .entry(&import.specifier)
                    .or_insert_with(|| self.sources_of(package, &import.specifier));
                let reason = format!("{} ({})", import.specifier, import.file);
                let importers = groups.entry(sources.clone()).or_default();
                let known = importers.entry(import.file.clone()).or_insert_with(|| reason.clone());
                if js::compare(&reason, known).is_lt() {
                    *known = reason;
                }
            }
            let group = |(sources, importers)| Rc::new(Dependents { sources, importers });
            groups.into_iter().map(group).collect()
        })
    }

    /// Whether the import doesn't lead to source of the package.
    fn is_open(&self, package: &OwnPackage, read: &ReadImport, build: &Build) -> bool {
        let NamedImport { file, specifier, .. } = &read.import;
        let resolved = self.target_of(read);
        let is_project_file = |path: &str| self.project_files.contains(path);
        let meant =
            self.modules.packages_meant_by(file, specifier, resolved.as_deref(), is_project_file);
        if meant.is_some_and(|meant| meant.iter().all(|one| one.folder() != package.folder())) {
            return false;
        }
        resolved.is_none_or(|resolved| {
            !is_project_file(&resolved)
                || package.is_not_source(&resolved)
                || build.is_from_source(self, &resolved)
        })
    }

    /// What an entry of the package is certainly made of. If a build is among
    /// its files, that can be anything in the package.
    fn sources_of(&self, package: &OwnPackage, specifier: &str) -> Vec<String> {
        let folder = package.folder();
        let subpath = format!(".{}", &specifier[package.name().len()..]);
        let targets: Vec<_> = entry_targets(package.manifest(), &subpath)
            .iter()
            .map(|target| join(folder, target))
            .filter(|path| !is_declaration(path))
            .collect();
        let is_source = |path: &&String| {
            ends_with_one(path, &TYPESCRIPT)
                && self.project_files.contains(*path)
                && !package.is_not_source(path)
        };
        let sources: Vec<_> = targets.iter().filter(is_source).cloned().collect();
        let mut sources = if !sources.is_empty() && sources.len() == targets.len() {
            sources
        } else if !sources.is_empty() && subpath != "." {
            sources.iter().map(|path| folder_of(path).to_owned()).collect()
        } else {
            let around = targets.iter().filter_map(|path| self.innermost(path));
            let around = around.map(|package| package.folder().to_owned());
            std::iter::once(folder.to_owned()).chain(around).collect()
        };
        sources.sort_by(|a, b| js::compare(a, b));
        sources.dedup();
        sources
    }
}

/// Where the source of a file could be that Git tracks although it was built.
struct Build {
    folder: String,
    /// The package itself and what is in it.
    folders: Vec<String>,
}

impl Build {
    fn of(dependents: &PackageDependents, package: &OwnPackage) -> Self {
        let folder = package.folder();
        let mut folders = vec![folder.to_owned()];
        let entries = std::fs::read_dir(dependents.modules.root.join(folder));
        for entry in entries.into_iter().flatten().flatten() {
            let name = entry.file_name();
            let is_folder = entry.file_type().is_ok_and(|kind| kind.is_dir());
            if is_folder && name != "node_modules" {
                folders.push(join(folder, &name.to_string_lossy()));
            }
        }
        Self { folder: folder.to_owned(), folders }
    }

    /// `lib/a.js` beside `src/a.ts`.
    fn is_from_source(&self, dependents: &PackageDependents, path: &str) -> bool {
        let Some(name) = JAVASCRIPT.iter().find_map(|end| path.strip_suffix(end)) else {
            return false;
        };
        let inside = match &*self.folder {
            "." => name.to_owned(),
            folder => relative(Path::new(folder), Path::new(name)),
        };
        let below = inside.match_indices('/').map(|(slash, _)| &inside[slash + 1..]);
        std::iter::once(&*inside).chain(below).any(|name| {
            self.folders.iter().any(|folder| {
                let path = join(folder, name);
                TYPESCRIPT
                    .iter()
                    .any(|end| dependents.project_files.contains(&format!("{path}{end}")))
            })
        })
    }
}

fn entry_targets(package: &Manifest, subpath: &str) -> Vec<String> {
    let Some(exports) = package.field("exports") else {
        if subpath != "." {
            return vec![subpath.to_owned()];
        }
        let fields = ["main", "module"].map(|field| package.fields.get(field));
        return fields.into_iter().flatten().flat_map(texts).map(str::to_owned).collect();
    };
    let (entry, star): (Option<&Value>, _) = entry_of(exports, subpath);
    let targets = entry.map_or_else(Vec::new, texts);
    targets.into_iter().map(|target| replace_stars(target, star)).collect()
}
