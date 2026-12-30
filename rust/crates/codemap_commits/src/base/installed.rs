//! What is installed for the project, for a commit in a folder of its own.
//! Each `node_modules` there is a link to the one of the project. One that
//! holds packages of the repository is a folder of links, and those lead to
//! the packages as they were in the commit.

use std::fs::{self, DirEntry};
use std::path::{Path, PathBuf};

use codemap_modules::Moved;
use codemap_project::{Refusal, paths};
use codemap_text::js;
use rustc_hash::FxHashMap;
use sha2::{Digest, Sha256};

use crate::commit::{Commit, FileKind};

const MODULES: &str = "node_modules";

/// Where the commit may have a `node_modules`: beside each manifest, and in all
/// folders from the top of the repository to the project. `""` is the top.
pub(super) fn places(commit: &Commit, project: &str) -> Vec<String> {
    let mut places: Vec<String> = Vec::from([String::new()]);
    places.extend(project.match_indices('/').map(|(slash, _)| project[..slash].to_owned()));
    places.push(project.to_owned());
    places.extend(manifests(commit, &["package.json", "tsconfig.json"]).map(str::to_owned));
    places.sort_unstable_by(|a, b| js::compare(a, b));
    places.dedup();
    places
}

/// The folders of the files with these names.
fn manifests<'a>(commit: &'a Commit, names: &[&str]) -> impl Iterator<Item = &'a str> {
    commit.files.iter().filter(|file| file.kind == FileKind::File).filter_map(|file| {
        let (folder, name) = file.path.rsplit_once('/').unwrap_or(("", &file.path));
        let is_installed = || folder.split('/').any(|part| [MODULES, ".codemap"].contains(&part));
        (names.contains(&name) && !is_installed()).then_some(folder)
    })
}

pub(super) struct Installed {
    place: String,
    packages: Vec<Package>,
}

struct Package {
    name: String,
    /// Empty for one that is no link.
    target: String,
}

impl Installed {
    /// What is in the `node_modules` of the project in these places. Hidden
    /// folders belong to tools.
    pub(super) fn read(top: &Path, places: &[String]) -> Vec<Self> {
        places
            .iter()
            .filter_map(|place| {
                let modules = top.join(place).join(MODULES);
                let mut packages = Vec::new();
                for (name, entry) in entries(&modules)? {
                    if name.starts_with('@') {
                        for (inner, entry) in entries(&modules.join(&name)).unwrap_or_default() {
                            packages.push(Package::new(format!("{name}/{inner}"), &entry));
                        }
                    } else {
                        packages.push(Package::new(name, &entry));
                    }
                }
                Some(Self { place: place.clone(), packages })
            })
            .collect()
    }
}

impl Package {
    fn new(name: String, entry: &DirEntry) -> Self {
        let is_link = entry.file_type().is_ok_and(|kind| kind.is_symlink());
        let target = if is_link { fs::read_link(entry.path()).ok() } else { None };
        let target = target.map(|target| paths::with_slashes(&target.to_string_lossy()));
        Self { name, target: target.unwrap_or_default() }
    }
}

fn entries(folder: &Path) -> Option<Vec<(String, DirEntry)>> {
    let mut entries: Vec<_> = fs::read_dir(folder)
        .ok()?
        .flatten()
        .map(|entry| (entry.file_name().to_string_lossy().into_owned(), entry))
        .filter(|(name, _)| !name.starts_with('.'))
        .collect();
    entries.sort_unstable_by(|(a, _), (b, _)| js::compare(a, b));
    Some(entries)
}

/// Changes as soon as packages come, go, or lead somewhere else.
pub(super) fn stamp(places: &[String], installed: &[Installed]) -> String {
    let levels: Vec<_> = installed
        .iter()
        .map(|Installed { place, packages }| {
            let packages: Vec<_> =
                packages.iter().map(|package| [&package.name, &package.target]).collect();
            serde_json::json!([place, packages])
        })
        .collect();
    let hash = Sha256::digest(serde_json::json!([places, levels]).to_string());
    hash.iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

/// What a resolver finds behind the links counts as a part of the commit.
pub(super) fn moved(top: &Path, folder: &Path, places: &[String]) -> Vec<Moved> {
    let (top, folder) = (paths::canonical(top), paths::canonical(folder));
    places
        .iter()
        .map(|place| (top.join(place).join(MODULES), folder.join(place).join(MODULES)))
        .filter(|(modules, _)| modules.exists())
        .map(|(modules, to)| Moved { from: paths::canonical(&modules), to })
        .collect()
}

pub(super) fn link(
    top: &Path,
    folder: &Path,
    commit: &Commit,
    installed: &[Installed],
) -> Result<(), Refusal> {
    let top = &paths::canonical(top);
    let own = OwnPackages::read(commit, folder);
    for Installed { place, packages } in installed {
        let modules = top.join(place).join(MODULES);
        let copy = folder.join(place).join(MODULES);
        if copy.exists() {
            continue;
        }
        link_all(top, folder, &own, packages, &modules, &copy)?;
    }
    Ok(())
}

fn link_all(
    top: &Path,
    folder: &Path,
    own: &OwnPackages,
    packages: &[Package],
    modules: &Path,
    copy: &Path,
) -> Result<(), Refusal> {
    let cannot = |what: &str, error: &std::io::Error| {
        Refusal(format!("cannot link {what} into the base snapshot ({error})."))
    };
    let cannot_link = |error| cannot(MODULES, &error);
    let places: Vec<(&Package, Place)> =
        packages.iter().map(|package| (package, Place::of(package, modules, top))).collect();
    if !places.iter().any(|(_, place)| matches!(place, Place::InRepository(_))) {
        if let Some(parent) = copy.parent() {
            fs::create_dir_all(parent).map_err(cannot_link)?;
        }
        return make_link(modules, copy).map_err(cannot_link);
    }
    fs::create_dir_all(copy).map_err(cannot_link)?;
    for (Package { name, .. }, place) in places {
        let target = match place {
            Place::InRepository(path) => {
                let same = folder.join(path);
                if same.exists() { Some(same) } else { own.folder_of(name) }
            }
            Place::Elsewhere(path) => Some(path),
            Place::Nowhere => None,
        };
        let Some(target) = target else { continue };
        let link = copy.join(name);
        link.parent()
            .map_or(Ok(()), fs::create_dir_all)
            .and_then(|()| make_link(&target, &link))
            .map_err(|error| cannot(&format!("\"{name}\""), &error))?;
    }
    Ok(())
}

/// Where an installed package is.
enum Place {
    /// Below the top of the repository, as a package of it.
    InRepository(String),
    Elsewhere(PathBuf),
    /// A link that leads to nothing.
    Nowhere,
}

impl Place {
    fn of(package: &Package, modules: &Path, top: &Path) -> Self {
        let path = modules.join(&package.name);
        let real =
            if package.target.is_empty() { Some(path) } else { dunce::canonicalize(path).ok() };
        let Some(real) = real else { return Self::Nowhere };
        match paths::below(top, &real) {
            Some(path) if !path.is_empty() && !path.split('/').any(|part| part == MODULES) => {
                Self::InRepository(path)
            }
            _ => Self::Elsewhere(real),
        }
    }
}

/// The packages of the commit by their names: one can have moved since then.
struct OwnPackages<'a> {
    folder: &'a Path,
    /// Nothing for a name that two of them have.
    places: FxHashMap<String, Option<&'a str>>,
}

impl<'a> OwnPackages<'a> {
    fn read(commit: &'a Commit, folder: &'a Path) -> Self {
        let mut places = FxHashMap::default();
        for place in manifests(commit, &["package.json"]) {
            if let Some(name) = name_in(&folder.join(place).join("package.json")) {
                places.entry(name).and_modify(|known| *known = None).or_insert(Some(place));
            }
        }
        Self { folder, places }
    }

    fn folder_of(&self, name: &str) -> Option<PathBuf> {
        self.places.get(name).copied().flatten().map(|place| self.folder.join(place))
    }
}

fn name_in(manifest: &Path) -> Option<String> {
    let manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(manifest).ok()?).ok()?;
    Some(manifest.get("name")?.as_str()?.to_owned()).filter(|name| !name.is_empty())
}

#[cfg(unix)]
fn make_link(target: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

/// Unlike a symbolic link, a junction needs no special right.
#[cfg(windows)]
fn make_link(target: &Path, link: &Path) -> std::io::Result<()> {
    junction::create(target, link)
}
