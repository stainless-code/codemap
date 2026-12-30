//! What a package offers and needs: from the installed one, from the one in the
//! project, or from the lockfile.

use std::path::{Path, PathBuf};

use rustc_hash::FxHashMap;
use serde_json::Value;

use super::lockfile::Lockfiles;
use super::{ManifestFile, Manifests, read_text};
use crate::json::{self, Object};
use crate::manifest::DEPENDENCY_FIELDS;
use crate::memo::Memo;
use crate::paths::{folder_of, name_of, resolve};

/// `None`: nobody knows.
type Names = Option<Vec<String>>;

pub(super) struct PackageFacts<'a> {
    root: &'a Path,
    /// The packages of the project, by name.
    own: FxHashMap<&'a str, &'a ManifestFile>,
    install_folders: Memo<PathBuf, Vec<PathBuf>>,
    installed: Memo<PathBuf, Option<Installed>>,
    lockfiles: Lockfiles,
}

#[derive(Clone, Default)]
struct Installed {
    commands: Vec<String>,
    peers: Vec<String>,
}

impl<'a> PackageFacts<'a> {
    pub(super) fn new(root: &'a Path, manifests: &'a Manifests) -> Self {
        let own = manifests.values().filter_map(|manifest| Some((manifest.name()?, manifest)));
        Self {
            root,
            own: own.collect(),
            install_folders: Memo::default(),
            installed: Memo::default(),
            lockfiles: Lockfiles::default(),
        }
    }

    /// The commands of a package, and the peers that it needs and `importer` has.
    pub(super) fn of(&self, importer: &ManifestFile, name: &str) -> (Names, Names) {
        let folder = resolve(self.root, folder_of(&importer.path));
        let (commands, peers) = match self.find_installed(&folder, name) {
            Some(Installed { commands, peers }) => (Some(commands), Some(peers)),
            None => (None, None),
        };
        let own = || self.own.get(name).map(|own| required_peers(&own.fields));
        let mut peers = peers.or_else(own).or_else(|| self.lockfiles.peers_of(&folder, name));
        if let Some(peers) = &mut peers {
            peers.retain(|peer| declares(importer, peer));
        }
        (commands, peers)
    }

    fn find_installed(&self, folder: &Path, name: &str) -> Option<Installed> {
        self.install_folders_above(folder).iter().find_map(|modules| {
            let file = resolve(modules, name).join("package.json");
            self.installed.get(file.as_path(), || Installed::read(&file, name))
        })
    }

    fn install_folders_above(&self, folder: &Path) -> Vec<PathBuf> {
        self.install_folders.get(folder, || {
            let own = folder.join("node_modules");
            let mut folders = if codemap_disk::exists(&own) { vec![own] } else { Vec::new() };
            if let Some(parent) = folder.parent() {
                folders.extend(self.install_folders_above(parent));
            }
            folders
        })
    }
}

impl Installed {
    /// An install that stops half-way can leave a broken file.
    fn read(file: &Path, name: &str) -> Option<Self> {
        let value = json::parse(&read_text(file)?)?;
        let Some(manifest) = value.as_object() else {
            return Some(Self::default());
        };
        let commands = match manifest.get("bin") {
            Some(Value::String(_)) => vec![name_of(name).to_owned()],
            Some(Value::Object(commands)) => commands.keys().cloned().collect(),
            _ => Vec::new(),
        };
        Some(Self { commands, peers: required_peers(manifest) })
    }
}

fn declares(manifest: &ManifestFile, name: &str) -> bool {
    DEPENDENCY_FIELDS.iter().any(|field| {
        let declared = manifest.fields.get(*field).and_then(Value::as_object);
        declared.is_some_and(|declared| declared.contains_key(name))
    })
}

/// `bun.lock` has a list of the optional ones.
pub(super) fn required_peers(manifest: &Object) -> Vec<String> {
    let settings = manifest.get("peerDependenciesMeta");
    let optional = manifest.get("optionalPeers").and_then(Value::as_array);
    let is_optional = |name: &str| {
        let setting = settings.and_then(|settings| settings.get(name)?.get("optional"));
        setting == Some(&Value::Bool(true))
            || optional.is_some_and(|names| names.iter().any(|optional| optional == name))
    };
    let peers = manifest.get("peerDependencies").and_then(Value::as_object);
    let names = peers.into_iter().flat_map(Object::keys);
    names.filter(|name| !is_optional(name)).cloned().collect()
}
