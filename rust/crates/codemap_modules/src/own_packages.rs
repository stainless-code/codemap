//! Which package of the project an import means, also when nothing is installed.

use std::path::{Path, PathBuf};
use std::rc::Rc;

use indexmap::IndexMap;
use serde_json::Value;

use crate::json::is_truthy;
use crate::manifest::{Found, Manifest};
use crate::memo::Memo;
use crate::paths::{self, ends_with_one, folder_of, folders_up_from, is_in_folder};
use crate::specifier::package_name;
use crate::version_range::satisfies;
use crate::workspaces::workspace_folders;

type Members = IndexMap<String, Vec<Rc<Manifest>>>;

pub(crate) struct OwnPackages {
    root: PathBuf,
    manifests: Memo<String, Found>,
    workspaces: Memo<String, Rc<Members>>,
    named: Memo<(String, String), Option<Named>>,
    real_paths: Memo<String, Option<PathBuf>>,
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
            named: Memo::default(),
            real_paths: Memo::default(),
        }
    }

    /// `file` is relative to the project.
    pub(crate) fn package_of_import(&self, file: &str, specifier: &str) -> Option<Rc<Manifest>> {
        let folder = folder_of(file);
        let name = package_name(specifier);
        let key = (folder.to_owned(), name.to_owned());
        let found = self.named.get(&key, || {
            let is_own_code = !folder.split('/').any(|part| matches!(part, "node_modules" | ".."));
            let found = is_own_code.then(|| self.find_package(folder, name)).flatten()?;
            // A copy from npm goes before the source beside it.
            (!found.is_installed || !self.is_copy_installed(folder, &found.package))
                .then_some(found)
        });
        found.map(|found| found.package)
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
            for path in workspace_folders(&self.root.join(folder)) {
                if let Found::Manifest(member) = self.manifest_in(&paths::join(folder, &path))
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
        let range = member.name().and_then(|name| importer.dependency(name));
        !is_installed || links_own_package(range, member.fields.get("version"))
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

fn links_own_package(range: Option<&Value>, version: Option<&Value>) -> bool {
    let Some(range) = range.and_then(Value::as_str) else {
        return false;
    };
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
