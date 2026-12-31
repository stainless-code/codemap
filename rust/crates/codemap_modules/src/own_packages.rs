//! Which package of the project an import means, also when nothing is installed.

use std::path::{Path, PathBuf};
use std::rc::Rc;

use indexmap::IndexMap;
use serde_json::Value;

use crate::deno::{ImportMap, Mapped, package_of_registry};
use crate::json::{is_truthy, texts};
use crate::manifest::{Found, Manifest, entry_of};
use crate::memo::Memo;
use crate::own_source::select_target;
use crate::paths::{self, ends_with_one, folder_of, folders_up_from, is_in_folder};
use crate::specifier::{is_package, is_relative, package_name};
use crate::version_range::satisfies;
use crate::workspaces::workspace_folders;

type Members = IndexMap<String, Vec<Rc<Manifest>>>;

pub(crate) struct OwnPackages {
    root: PathBuf,
    manifests: Memo<String, Found>,
    workspaces: Memo<String, Rc<Members>>,
    member_folders: Memo<String, Rc<[String]>>,
    import_maps: Memo<String, Rc<[Rc<ImportMap>]>>,
    named: Memo<(String, String), Option<Named>>,
    real_paths: Memo<String, Option<PathBuf>>,
    uses: Memo<String, bool>,
}

#[derive(Clone)]
struct Named {
    package: Rc<Manifest>,
    is_installed: bool,
}

impl OwnPackages {
    pub(crate) fn new(root: &Path) -> Self {
        Self {
            root: root.to_owned(),
            manifests: Memo::default(),
            workspaces: Memo::default(),
            member_folders: Memo::default(),
            import_maps: Memo::default(),
            named: Memo::default(),
            real_paths: Memo::default(),
            uses: Memo::default(),
        }
    }

    /// `file` is relative to the project.
    pub(crate) fn package_of_import(&self, file: &str, specifier: &str) -> Option<Rc<Manifest>> {
        let folder = folder_of(file);
        let name = package_name(specifier);
        let key = (folder.to_owned(), name.to_owned());
        let found = self.named.get(&key, || {
            let found = if is_own_code(folder) { self.find_package(folder, name) } else { None }?;
            // A copy from npm goes before the source beside it.
            (!found.is_installed || !self.is_copy_installed(folder, &found.package))
                .then_some(found)
        });
        found.map(|found| found.package)
    }

    /// Where the `imports` of a `deno.json` lead, if one of them speaks of the import,
    /// or those of a `package.json`, if that is another package of the project.
    pub(crate) fn mapped(&self, file: &str, specifier: &str) -> Option<Mapped> {
        if is_relative(specifier) {
            return None;
        }
        if specifier.starts_with('#')
            && let Some(name) = self.package_behind(folder_of(file), specifier)
            && self.package_of_import(file, &name).is_some()
        {
            return Some(Mapped::Package(name));
        }
        let maps = self.import_maps_for(folder_of(file));
        let target = maps.iter().find_map(|map| map.target_of(file, specifier));
        target.or_else(|| package_of_registry(specifier).map(Mapped::Package))
    }

    /// The nearest one, and for a member of a workspace the one at the top of it.
    pub(crate) fn import_maps_for(&self, folder: &str) -> Rc<[Rc<ImportMap>]> {
        self.import_maps.get(folder, || {
            let mut maps: Vec<Rc<ImportMap>> = Vec::new();
            let mut nearest = None;
            for folder in folders_up_from(folder).filter(|folder| is_own_code(folder)) {
                let Some(map) = ImportMap::read(&self.root, folder) else { continue };
                let has_member = |member: &str| {
                    map.has_workspace && self.member_folders(folder).iter().any(|it| it == member)
                };
                if nearest.is_none_or(has_member) {
                    let is_top = map.has_workspace;
                    maps.push(Rc::new(map));
                    if is_top {
                        break;
                    }
                }
                nearest = nearest.or(Some(folder));
            }
            maps.into()
        })
    }

    /// From the top of the project.
    fn member_folders(&self, workspace: &str) -> Rc<[String]> {
        self.member_folders.get(workspace, || {
            let folders = workspace_folders(&self.root.join(workspace)).into_iter();
            folders.map(|folder| paths::join(workspace, &folder)).collect()
        })
    }

    /// Where the `imports` of the package around `folder` lead for a `#name`.
    pub(crate) fn private_import_places(&self, folder: &str, specifier: &str) -> Vec<String> {
        let Some(manifest) = self.nearest_package_json(folder) else {
            return Vec::new();
        };
        let entry = manifest.fields.get("imports").map(|imports| entry_of(imports, specifier));
        let Some((Some(entry), star)) = entry else {
            return Vec::new();
        };
        let targets = texts(entry).into_iter();
        targets.map(|target| paths::join(&manifest.folder, &target.replace('*', star))).collect()
    }

    /// `@acme/lib/task` for `#lib/task`, with `"#lib/*": "@acme/lib/*"` in `imports`.
    fn package_behind(&self, folder: &str, specifier: &str) -> Option<String> {
        let manifest = self.own_package_json(folder)?;
        let (entry, star) = entry_of(manifest.fields.get("imports")?, specifier);
        let target = select_target(entry?, &["node", "import"], false)?.as_str()?;
        is_package(target).then(|| target.replace('*', star))
    }

    pub(crate) fn nearest_manifest(&self, folder: &str) -> Option<Rc<Manifest>> {
        folders_up_from(folder).find_map(|folder| match self.manifest_in(folder) {
            Found::Manifest(manifest) => Some(manifest),
            _ => None,
        })
    }

    /// `#name` is up to this one alone.
    pub(crate) fn nearest_package_json(&self, folder: &str) -> Option<Rc<Manifest>> {
        folders_up_from(folder).find_map(|folder| match self.manifest_in(folder) {
            Found::Manifest(manifest) if manifest.has_package_json => Some(manifest),
            _ => None,
        })
    }

    /// The same for code of the project.
    pub(crate) fn own_package_json(&self, folder: &str) -> Option<Rc<Manifest>> {
        self.nearest_package_json(folder).filter(|_| is_own_code(folder))
    }

    /// Whether a package around the folder names this one, or is it.
    pub(crate) fn knows(&self, folder: &str, name: &str) -> bool {
        folders_up_from(folder).any(|folder| match self.manifest_in(folder) {
            Found::Manifest(manifest) => {
                manifest.name() == Some(name) || manifest.dependency(name).is_some()
            }
            _ => false,
        })
    }

    /// Whether a package around the folder depends on one of these.
    pub(crate) fn uses_one_of(&self, folder: &str, names: &[&str]) -> bool {
        self.uses.get(folder, || {
            is_own_code(folder)
                && folders_up_from(folder).any(|folder| match self.manifest_in(folder) {
                    Found::Manifest(manifest) => {
                        names.iter().any(|name| manifest.dependency(name).is_some())
                    }
                    _ => false,
                })
        })
    }

    /// The nearest folder around `folder` whose `package.json` names `package`.
    pub(crate) fn folder_using(&self, folder: &str, package: &str) -> Option<String> {
        if !is_own_code(folder) {
            return None;
        }
        folders_up_from(folder).find_map(|folder| match self.manifest_in(folder) {
            Found::Manifest(manifest) if manifest.dependency(package).is_some() => {
                Some(folder.to_owned())
            }
            _ => None,
        })
    }

    /// The package whose `package.json` is in this very folder.
    pub(crate) fn named_package_in(&self, folder: &str) -> Option<Rc<Manifest>> {
        if !is_own_code(folder) {
            return None;
        }
        match self.manifest_in(folder) {
            Found::Manifest(manifest) if manifest.name().is_some() => Some(manifest),
            _ => None,
        }
    }

    /// Whether there is a `package.json` that nobody can read.
    pub(crate) fn is_unreadable(&self, folder: &str) -> bool {
        is_own_code(folder) && matches!(self.manifest_in(folder), Found::Unreadable)
    }

    fn manifest_in(&self, folder: &str) -> Found {
        self.manifests.get(folder, || Manifest::read(&self.root, folder))
    }

    fn find_package(&self, folder: &str, name: &str) -> Option<Named> {
        let mut is_nearest = true;
        let mut declared_by: Option<Rc<Manifest>> = None;
        for folder in folders_up_from(folder) {
            let found = self.manifest_in(folder);
            if let Found::Manifest(manifest) = &found {
                if is_nearest
                    && manifest.name() == Some(name)
                    && manifest.fields.get("exports").is_some_and(is_truthy)
                {
                    return Some(Named { package: Rc::clone(manifest), is_installed: false });
                }
                is_nearest = false;
                if declared_by.is_none() && manifest.dependency(name).is_some() {
                    declared_by = Some(Rc::clone(manifest));
                }
            }
            if matches!(found, Found::Nothing) && folder != "." {
                continue;
            }
            let members = self.members_of(folder);
            let Some(members_named) = members.get(name) else {
                continue;
            };
            let [member] = members_named.as_slice() else {
                return None;
            };
            return self
                .takes_from_workspace(declared_by.as_deref(), member, folder)
                .then(|| Named { package: Rc::clone(member), is_installed: true });
        }
        None
    }

    fn members_of(&self, folder: &str) -> Rc<Members> {
        self.workspaces.get(folder, || {
            let mut members = Members::new();
            for folder in &*self.member_folders(folder) {
                if let Found::Manifest(member) = self.manifest_in(folder)
                    && let Some(name) = member.name()
                {
                    members.entry(name.to_owned()).or_default().push(Rc::clone(&member));
                }
            }
            Rc::new(members)
        })
    }

    fn takes_from_workspace(
        &self,
        importer: Option<&Manifest>,
        member: &Manifest,
        workspace: &str,
    ) -> bool {
        let Some(importer) = importer else {
            return true;
        };
        let is_installed = importer.folder == workspace
            || self
                .members_of(workspace)
                .values()
                .flatten()
                .any(|member| member.folder == importer.folder);
        !is_installed
            || member.name().is_some_and(|name| {
                links_own_package(name, importer.dependency(name), member.fields.get("version"))
            })
    }

    fn is_copy_installed(&self, folder: &str, package: &Manifest) -> bool {
        let own = self.real_path_of(&package.folder);
        let installed = package.name().and_then(|name| self.installed_path_of(folder, name));
        own.is_some() && installed.is_some() && own != installed
    }

    fn installed_path_of(&self, folder: &str, name: &str) -> Option<PathBuf> {
        folders_up_from(folder).find_map(|folder| {
            let modules = paths::join(folder, "node_modules");
            // Most folders have none, and a question for each package takes time.
            self.real_path_of(&modules)?;
            self.real_path_of(&paths::join(&modules, name))
        })
    }

    fn real_path_of(&self, path: &str) -> Option<PathBuf> {
        self.real_paths.get(path, || paths::existing_real_path(&self.root.join(path)))
    }
}

fn is_own_code(folder: &str) -> bool {
    !folder.starts_with('/') && !folder.split('/').any(|part| matches!(part, "node_modules" | ".."))
}

pub(crate) fn links_own_package(
    name: &str,
    range: Option<&Value>,
    version: Option<&Value>,
) -> bool {
    let Some(mut range) = range.and_then(Value::as_str) else {
        return false;
    };
    // Deno takes its own package without a version for any range.
    if range.starts_with("jsr:") && version.is_none() {
        return true;
    }
    // `npm:^1.0.0` of Yarn, `npm:core` and `npm:core@^1.0.0` of the others.
    if let Some(of_registry) = range.strip_prefix("npm:").or_else(|| range.strip_prefix("jsr:")) {
        range = match of_registry.strip_prefix(name) {
            Some("") => "*",
            Some(rest) if rest.starts_with('@') => rest[1..].split('/').next().unwrap_or_default(),
            _ => of_registry,
        };
    }
    ["workspace:", "link:", "file:", "portal:"].iter().any(|start| range.starts_with(start))
        || satisfies(version.and_then(Value::as_str).unwrap_or("0.0.0"), range)
}

pub(crate) fn is_declaration(path: &str) -> bool {
    ends_with_one(path, &[".d.ts", ".d.mts", ".d.cts"])
}

/// What a build writes into the folder of the package.
pub(crate) fn is_in_build_folder(package: &Manifest, path: &str) -> bool {
    let folder = package.folder.as_str();
    if !is_in_folder(folder, path) {
        return false;
    }
    let inside = if folder == "." { path } else { path.get(folder.len() + 1..).unwrap_or("") };
    matches!(inside.split('/').next(), Some("dist" | "build" | "out"))
}
