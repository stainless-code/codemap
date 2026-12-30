use std::path::{Path, PathBuf};

use indexmap::{IndexMap, IndexSet};
use rustc_hash::FxHashMap;
use serde_json::{Map, Value, json};

use super::key_of;
use super::manifests::ProjectManifest;
use crate::disk_state::{hash, hash_of_file, state_of};
use crate::manifest::DEPENDENCY_FIELDS;
use crate::own_packages::links_own_package;
use crate::packages::LOCKFILES;
use crate::paths::{is_in_folder, join, real_path, text};
use crate::workspaces::workspace_folders;

/// Every `node_modules` that counts for the project, and every lockfile.
pub(super) struct Installs {
    /// Beside a manifest of the project.
    own: Vec<InstallFolder>,
    /// Above the project.
    above: Vec<InstallFolder>,
    lockfiles: Vec<String>,
}

struct InstallFolder {
    /// The one that has it, below the project.
    folder: String,
    path: PathBuf,
    state: String,
    names: Vec<String>,
}

/// The folder of a manifest, and the package that it takes from npm although
/// the project has one with that name.
pub(super) type NpmCopy<'a> = (&'a str, &'a str);

impl Installs {
    pub(super) fn find(root: &Path, manifests: &[ProjectManifest], above: &[&Path]) -> Self {
        let folders = manifests.iter().map(|manifest| manifest.folder.as_str());
        let folders: IndexSet<&str> = std::iter::once(".").chain(folders).collect();
        let place = |folder: &str| if folder == "." { root.to_owned() } else { root.join(folder) };
        let above = || above.iter().map(|folder| folder.to_path_buf());
        Self {
            own: folders
                .iter()
                .filter_map(|folder| InstallFolder::of(folder, &place(folder)))
                .collect(),
            above: above().filter_map(|folder| InstallFolder::of("", &folder)).collect(),
            lockfiles: folders
                .iter()
                .map(|folder| place(folder))
                .chain(above())
                .flat_map(|folder| LOCKFILES.map(|name| format!("{}/{name}", text(&folder))))
                .filter(|path| codemap_disk::exists(Path::new(path)))
                .collect(),
        }
    }

    /// The times of the folders tell, without a look at each package.
    pub(super) fn hash(&self) -> String {
        let folders = self.own.iter().chain(&self.above).map(|folder| {
            let scopes = folder.names.iter().filter(|name| name.starts_with('@'));
            let scopes = scopes.map(|scope| json!(state_of(&folder.path.join(scope))));
            let start = [json!(text(&folder.path)), json!(folder.state)];
            start.into_iter().chain(scopes).collect::<Value>()
        });
        let lockfiles = self.lockfiles.iter().map(|path| json!([path, state_of(Path::new(path))]));
        hash(&json!([folders.collect::<Value>(), lockfiles.collect::<Value>()]).to_string())
    }

    /// The packages of the project that are installed as something else than a
    /// link to their folder.
    pub(super) fn own_packages(
        &self,
        root: &Path,
        manifests: &[ProjectManifest],
        workspaces: &IndexSet<&str>,
        copies: &[NpmCopy],
    ) -> Vec<String> {
        if workspaces.is_empty() || self.own.is_empty() {
            return Vec::new();
        }
        let mut members: FxHashMap<String, &str> = FxHashMap::default();
        for workspace in workspaces {
            for folder in workspace_folders(&root.join(workspace)) {
                members.insert(join(workspace, &folder), workspace);
            }
        }
        let mut owners: IndexMap<&str, Vec<&str>> = IndexMap::new();
        for manifest in manifests {
            if let Some(name) = manifest.name().filter(|name| !name.is_empty()) {
                owners.entry(name).or_default().push(&manifest.folder);
            }
        }
        let mut found = Vec::new();
        for InstallFolder { folder, path, names, .. } in &self.own {
            for (name, owners) in &owners {
                let first = name.split('/').next().unwrap_or(name);
                let path = path.join(name);
                if !names.iter().any(|name| name == first)
                    || codemap_disk::symlink_metadata(&path).is_err()
                {
                    continue;
                }
                let path = real_path(&path);
                let target = key_of(root, &path);
                let is_link_to_member = matches!(owners[..], [owner] if target == owner)
                    && !copies.iter().any(|(_, copy)| copy == name)
                    && members
                        .get(&target)
                        .is_some_and(|workspace| is_in_folder(workspace, folder));
                let manifest =
                    if is_link_to_member { None } else { hash_of_file(&path.join("package.json")) };
                let key = json!([folder, target, manifest]);
                found.push((*name, is_link_to_member, format!("{name} {key}")));
            }
        }
        let is_elsewhere =
            |name: &str| found.iter().any(|(other, is_link, _)| *other == name && !is_link);
        let found = found.iter().filter(|(name, ..)| is_elsewhere(name));
        found.map(|(.., text)| text.clone()).collect()
    }
}

impl InstallFolder {
    fn of(folder: &str, place: &Path) -> Option<Self> {
        let path = place.join("node_modules");
        let state = state_of(&path)?;
        let entries = codemap_disk::read_dir(&path).into_iter().flatten().flatten();
        let mut names: Vec<String> =
            entries.map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        // The order of the disk is by chance.
        names.sort_unstable();
        Some(Self { folder: folder.to_owned(), path, state, names })
    }
}

pub(super) fn npm_copies(manifests: &[ProjectManifest]) -> Vec<NpmCopy<'_>> {
    let mut versions: FxHashMap<&str, Vec<Option<&Value>>> = FxHashMap::default();
    for manifest in manifests {
        if let Some(name) = manifest.name() {
            versions.entry(name).or_default().push(manifest.fields.get("version"));
        }
    }
    let mut copies = Vec::new();
    for ProjectManifest { folder, fields } in manifests {
        let declared = DEPENDENCY_FIELDS.iter().filter_map(|field| fields.get(*field)?.as_object());
        let declared: IndexMap<&str, &Value> =
            declared.flat_map(Map::iter).map(|(name, range)| (name.as_str(), range)).collect();
        for (name, range) in declared {
            let mut own = versions.get(name).into_iter().flatten();
            if own.any(|version| !links_own_package(Some(range), *version)) {
                copies.push((folder.as_str(), name));
            }
        }
    }
    copies
}
