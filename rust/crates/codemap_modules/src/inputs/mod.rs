//! Everything outside of the files themselves that decides where imports lead.
//! If one of it changes, an update isn't enough.

mod installed;
mod manifests;

use std::path::{Path, PathBuf};
use std::rc::Rc;

use codemap_text::{DENO_CONFIGS, VITE_CONFIGS, is_deno_config};
use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};
use serde_json::{Value, json};

use crate::deno;
use crate::disk_state::{hash, hash_of_file};
use crate::json;
use crate::language::{LANGUAGES, Language};
use crate::moved::Moved;
use crate::packages::LOCKFILES;
use crate::paths::{folder_of, inside, name_of, real_path, text, with_slashes};
use crate::tsconfig::{Tsconfig, Tsconfigs, aliases_in};
use crate::workspaces::pnpm_patterns;
use installed::Installs;
use manifests::{ProjectManifest, beside_tracked_files, find_manifests, has_part, read_manifest};

const MANIFEST: &str = "package.json";
const TSCONFIG: &str = "tsconfig.json";

/// The part of the settings that decides which manifests count.
#[derive(Clone, Copy, Debug)]
pub struct Project<'a> {
    pub root: &'a Path,
    pub tsconfig: &'a Tsconfig,
    pub exclude_dir_names: &'a [String],
    /// Those that also leave out files that Git tracks.
    pub exclude_tracked_dir_names: &'a [String],
    /// Those beside JavaScript whose files and manifests count.
    pub languages: &'a [&'static Language],
}

/// Read them before the files. What changes while a run reads is then seen by
/// the next one.
#[derive(Debug, Default)]
pub struct ResolverInputs {
    /// Of all manifests and tsconfigs. If it changes, the index has to be new.
    pub fingerprint: String,
    /// Of what is installed. If it changes, imports of packages can lead
    /// somewhere else.
    pub installed: String,
    /// Below the project, others as a full path. Always with `/`.
    pub tsconfig_files: Vec<String>,
    /// Manifests in a folder that is left out, where Git tracks a file.
    pub tracked_manifests: Vec<String>,
    /// What `fingerprint` is made of: each with its path, or with a name for what
    /// is no single file.
    hashes: IndexMap<String, Option<String>>,
    /// Those of each language beside JavaScript, by its name.
    manifests_of: FxHashMap<&'static str, Vec<String>>,
}

impl ResolverInputs {
    /// `git_files` are the paths that Git tracks, and new ones that it doesn't
    /// ignore. Empty without a repository. `manifests` are those of the project
    /// if somebody has already looked for them.
    pub fn read(
        project: &Project,
        git_files: &FxHashSet<String>,
        manifests: Option<Vec<String>>,
    ) -> Self {
        let root = &real_path(project.root);
        let mut paths = manifests.unwrap_or_else(|| find_manifests(root, project, git_files));
        paths.extend(beside_tracked_files(root, project, git_files));
        // First those that Git lists. The order of the disk is by chance.
        paths.sort_by_cached_key(|path| (!git_files.contains(path), path.clone()));
        paths.dedup();
        let above: Vec<&Path> = root.ancestors().skip(1).collect();

        // Each with its path, or with a name for what is no single file.
        let mut hashes: IndexMap<String, Option<String>> = IndexMap::new();
        let mut manifests = Vec::new();
        for path in paths.iter().filter(|path| name_of(path) == MANIFEST) {
            let (hash, fields) = read_manifest(&root.join(path));
            if hash.is_some() {
                hashes.insert(path.clone(), hash);
            }
            let folder = folder_of(path).to_owned();
            manifests.extend(fields.map(|fields| ProjectManifest { folder, fields }));
        }
        for manifest in above.iter().map(|folder| folder.join(MANIFEST)) {
            if codemap_disk::exists(&manifest) {
                hashes.insert(key_of(root, &manifest), read_manifest(&manifest).0);
            }
        }

        for path in paths.iter().filter(|path| DENO_CONFIGS.contains(&name_of(path))) {
            hashes.extend(deno::inputs_of(root, path));
        }

        for path in paths.iter().filter(|path| VITE_CONFIGS.contains(&name_of(path))) {
            let aliases = aliases_in(&root.join(path));
            if !aliases.is_empty() {
                let below = |(name, place): &(String, String)| {
                    [name.clone(), key_of(root, Path::new(place))]
                };
                let aliases: Vec<_> = aliases.iter().map(below).collect();
                hashes.insert(path.clone(), Some(hash(&json!(aliases).to_string())));
            }
        }

        let named = manifests.iter().filter(|manifest| manifest.has_workspaces());
        let mut workspaces: IndexSet<&str> = named.map(|one| one.folder.as_str()).collect();
        let folders = std::iter::once(".").chain(paths.iter().map(|path| folder_of(path)));
        let folders: IndexSet<&str> = folders.collect();
        for folder in &folders {
            let patterns = pnpm_patterns(&root.join(folder));
            if !patterns.is_empty() {
                workspaces.insert(folder);
                let hash = hash(&Value::from(patterns).to_string());
                hashes.insert(format!("{folder}/pnpm-workspace.yaml"), Some(hash));
            }
        }

        let installs = Installs::find(root, &manifests, &above);
        let copies = installed::npm_copies(&manifests);
        let own = installs.own_packages(root, &manifests, &workspaces, &copies);
        hashes.insert(
            "npm copies of own packages".to_owned(),
            Some(hash_of_all(
                copies
                    .iter()
                    .map(|(folder, name)| json!({ "folder": folder, "name": name }).to_string()),
            )),
        );
        hashes.insert("installed own packages".to_owned(), Some(hash_of_all(own.into_iter())));

        let tsconfigs = paths.iter().filter(|path| name_of(path) == TSCONFIG);
        let tsconfigs = std::iter::once(root.join(TSCONFIG))
            .chain(tsconfigs.map(|path| root.join(path)))
            .chain(
                above
                    .iter()
                    .map(|folder| folder.join(TSCONFIG))
                    .filter(|path| codemap_disk::exists(path)),
            );
        let mut tsconfig_files = Vec::new();
        for path in tsconfig_inputs(project.tsconfig, tsconfigs.collect()) {
            let key = key_of(root, &path);
            hashes.insert(key.clone(), hash_of_file(&path));
            tsconfig_files.push(key);
        }
        tsconfig_files.sort_by(|a, b| json::compare(a, b));

        let mut manifests_of = FxHashMap::default();
        for language in project.languages {
            let is_manifest = |path: &&String| (language.is_manifest)(path);
            let manifests: Vec<String> = paths.iter().filter(is_manifest).cloned().collect();
            for path in &manifests {
                let text = codemap_disk::read(&root.join(path)).unwrap_or_default();
                let counts = (language.what_counts)(path, &String::from_utf8_lossy(&text));
                hashes.insert(path.clone(), Some(hash(&counts)));
            }
            manifests_of.insert(language.name, manifests);
        }

        hashes.sort_by(|a, _, b, _| json::compare(a, b));
        // `true` says that the folders could be listed.
        let fingerprint = hash(&json!([hashes.iter().collect::<Vec<_>>(), true]).to_string());
        let is_tracked = |path: &&String| has_part(path, project.exclude_dir_names);
        let tracked_manifests = paths.iter().filter(is_tracked).cloned().collect();
        Self {
            fingerprint,
            installed: installs.hash(),
            tsconfig_files,
            tracked_manifests,
            manifests_of,
            hashes,
        }
    }

    /// The manifests of a language, such as `pyproject.toml`. None if the project
    /// doesn't have it.
    pub fn manifests_of(&self, language: &Language) -> &[String] {
        self.manifests_of.get(language.name).map_or(&[], Vec::as_slice)
    }

    /// Whether imports lead to the same places in two folders that hold the same
    /// repository, as far as these files decide it. `top` is the top of the
    /// repository in each. Nothing above it counts.
    pub fn leads_like(&self, top: &Path, other: &Self, other_top: &Path) -> bool {
        self.hashes_below(top) == other.hashes_below(other_top)
    }

    fn hashes_below(&self, top: &Path) -> FxHashMap<String, &Option<String>> {
        let top = format!("{}/", with_slashes(&text(top)));
        let below_top = |(path, hash): (&String, _)| {
            if !Path::new(path).is_absolute() {
                return Some((path.clone(), hash));
            }
            Some((format!("/{}", path.strip_prefix(&top)?), hash))
        };
        self.hashes.iter().filter_map(below_top).collect()
    }
}

/// The configs that count, with all that they extend or refer to, by their real
/// paths. `nearest` are all that are called `tsconfig.json`.
pub fn tsconfigs_behind(
    setting: &Tsconfig,
    nearest: Vec<PathBuf>,
    moved: &[Moved],
) -> Vec<PathBuf> {
    let configs = match setting {
        Tsconfig::None => return Vec::new(),
        Tsconfig::File(path) => vec![path.clone()],
        Tsconfig::Nearest => nearest,
    };
    Tsconfigs::new(setting.clone(), Rc::from(moved)).inputs_of(configs)
}

/// The same as [`ResolverInputs::manifests_of`], for whoever needs nothing else.
pub fn find_manifests_of(project: &Project, language: &Language) -> Vec<String> {
    let root = real_path(project.root);
    let mut paths = find_manifests(&root, project, &FxHashSet::default());
    paths.retain(|path| (language.is_manifest)(path));
    paths.sort_unstable();
    paths
}

/// Whether a file counts because of its name alone, whatever a project includes.
pub fn is_read_by_name(path: &str) -> bool {
    let name = name_of(path);
    [MANIFEST, TSCONFIG, "pnpm-workspace.yaml"].contains(&name)
        || LOCKFILES.contains(&name)
        || VITE_CONFIGS.contains(&name)
        || is_deno_config(name)
        || LANGUAGES.iter().any(|language| (language.is_manifest)(path))
}

/// The versions of all packages, as an install found them.
pub fn is_lockfile(path: &str) -> bool {
    LOCKFILES.contains(&name_of(path))
}

fn tsconfig_inputs(setting: &Tsconfig, nearest: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut inputs = tsconfigs_behind(setting, nearest, &[]);
    inputs.retain(|path| !path.iter().any(|part| part == "node_modules"));
    inputs
}

fn key_of(root: &Path, path: &Path) -> String {
    inside(root, path).unwrap_or_else(|| with_slashes(&text(path)))
}

fn hash_of_all(texts: impl Iterator<Item = String>) -> String {
    let mut texts: Vec<String> = texts.collect();
    texts.sort_by(|a, b| json::compare(a, b));
    hash(&Value::from(texts).to_string())
}
