//! What the manifests say: which packages there are, where their crates begin, and
//! which name stands for which package.

use std::path::Path;

use rustc_hash::FxHashMap;
use toml::{Table, Value};

/// A `Cargo.toml` with a `[package]`.
#[derive(Debug, Default)]
pub(crate) struct Package {
    /// Relative to the project, without a slash at the end. Empty for the root.
    pub(crate) folder: String,
    /// As in the manifest: `codemap-db`.
    name: String,
    /// How others name its library: `codemap_db`.
    pub(crate) library: String,
    /// The file of `[lib]`, and those of `[[bin]]`, `[[test]]` and so on.
    pub(crate) library_file: String,
    pub(crate) written_roots: Vec<String>,
    /// The names of packages that the code can use, and which ones of the project they
    /// are. Those from elsewhere have none.
    pub(crate) names: FxHashMap<String, Option<usize>>,
}

#[derive(Debug, Default)]
pub(crate) struct Packages(pub(crate) Vec<Package>);

/// A manifest and its folder.
struct Manifest {
    folder: String,
    content: Table,
}

const DEPENDENCIES: [&str; 3] = ["dependencies", "dev-dependencies", "build-dependencies"];
const TARGETS: [&str; 4] = ["bin", "test", "bench", "example"];

impl Packages {
    /// `manifests` are all files with the name `Cargo.toml`, relative to `root`.
    pub(crate) fn read(root: &Path, manifests: &[String]) -> Self {
        let manifests: Vec<Manifest> = manifests
            .iter()
            .filter_map(|path| {
                let text = codemap_disk::read_to_string(&root.join(path)).ok()?;
                let folder = path.strip_suffix("Cargo.toml")?.trim_end_matches('/').to_owned();
                Some(Manifest { folder, content: text.parse().ok()? })
            })
            .collect();
        let packages: Vec<(&Manifest, &Table)> = manifests
            .iter()
            .filter_map(|one| Some((one, one.content.get("package")?.as_table()?)))
            .collect();
        let by_folder: FxHashMap<&str, usize> =
            packages.iter().enumerate().map(|(at, (one, _))| (&*one.folder, at)).collect();
        let mut all: Vec<Package> =
            packages.iter().map(|(manifest, package)| Package::of(manifest, package)).collect();
        for (at, (manifest, _)) in packages.iter().enumerate() {
            let workspace = workspace_of(manifest, &manifests);
            let mut names = FxHashMap::default();
            for (name, value) in dependencies_of(&manifest.content) {
                let own = folder_of(manifest, workspace, name, value)
                    .and_then(|folder| by_folder.get(&*folder).copied());
                // Under another name, `[lib] name` says nothing.
                let known = match own.map(|own| &all[own]) {
                    Some(own) if own.name == *name => own.library.clone(),
                    _ => name.replace('-', "_"),
                };
                // A package can stand in several lists.
                let target = names.entry(known).or_insert(own);
                *target = target.or(own);
            }
            all[at].names = names;
        }
        Self(all)
    }

    /// The package that a file belongs to: the one with the longest folder.
    pub(crate) fn around(&self, file: &str) -> Option<usize> {
        let holds = |package: &Package| {
            package.folder.is_empty()
                || file.strip_prefix(&*package.folder).is_some_and(|rest| rest.starts_with('/'))
        };
        let all = self.0.iter().enumerate().filter(|(_, package)| holds(package));
        all.max_by_key(|(_, package)| package.folder.len()).map(|(at, _)| at)
    }
}

impl Package {
    fn of(manifest: &Manifest, package: &Table) -> Self {
        let text = |table: Option<&Value>, key: &str| {
            table.and_then(|table| table.get(key)?.as_str().map(str::to_owned))
        };
        let library = manifest.content.get("lib");
        let name = package.get("name").and_then(Value::as_str).unwrap_or_default();
        let targets = TARGETS.iter().filter_map(|key| manifest.content.get(*key)?.as_array());
        let paths = targets.flatten().filter_map(|one| text(Some(one), "path"));
        let build = package.get("build").and_then(Value::as_str).map(str::to_owned);
        let place = |path: String| join(&manifest.folder, &path);
        Self {
            folder: manifest.folder.clone(),
            name: name.to_owned(),
            library: text(library, "name").unwrap_or_else(|| name.to_owned()).replace('-', "_"),
            library_file: place(text(library, "path").unwrap_or_else(|| "src/lib.rs".to_owned())),
            written_roots: paths.chain(build).map(place).collect(),
            names: FxHashMap::default(),
        }
    }

    /// Whether Cargo makes a crate of the file. Most are found by their place.
    pub(crate) fn is_root(&self, file: &str) -> bool {
        if file == self.library_file || self.written_roots.iter().any(|root| root == file) {
            return true;
        }
        let inside = file.strip_prefix(&*self.folder).map(|rest| rest.trim_start_matches('/'));
        let parts: Vec<&str> = inside.unwrap_or_default().split('/').collect();
        let is_target = |parts: &[&str]| matches!(parts, [_] | [_, "main.rs"]);
        match &parts[..] {
            ["build.rs"] | ["src", "main.rs"] => true,
            ["src", "bin", rest @ ..] | ["tests" | "benches" | "examples", rest @ ..] => {
                is_target(rest)
            }
            _ => false,
        }
    }
}

/// Of the manifest itself, and for a certain system.
fn dependencies_of(manifest: &Table) -> impl Iterator<Item = (&String, &Value)> {
    let of_systems = manifest.get("target").and_then(Value::as_table);
    let of_systems = of_systems.into_iter().flat_map(Table::values).filter_map(Value::as_table);
    std::iter::once(manifest)
        .chain(of_systems)
        .flat_map(|table| DEPENDENCIES.iter().filter_map(|key| table.get(*key)?.as_table()))
        .flatten()
}

/// The manifest that has the `[workspace]`.
fn workspace_of<'a>(manifest: &'a Manifest, all: &'a [Manifest]) -> Option<&'a Manifest> {
    let named = manifest.content.get("package").and_then(|package| package.get("workspace"));
    if let Some(folder) = named.and_then(Value::as_str) {
        let folder = join(&manifest.folder, folder);
        return all.iter().find(|other| other.folder == folder);
    }
    let is_around = |other: &&Manifest| {
        other.content.contains_key("workspace")
            && (other.folder.is_empty()
                || other.folder == manifest.folder
                || manifest
                    .folder
                    .strip_prefix(&*other.folder)
                    .is_some_and(|rest| rest.starts_with('/')))
    };
    all.iter().filter(is_around).max_by_key(|other| other.folder.len())
}

/// Where the package of a dependency is, if it is on this disk.
fn folder_of(
    manifest: &Manifest,
    workspace: Option<&Manifest>,
    name: &str,
    value: &Value,
) -> Option<String> {
    let path_in = |value: &Value| value.get("path")?.as_str().map(str::to_owned);
    if value.get("workspace").and_then(Value::as_bool) == Some(true) {
        let workspace = workspace?;
        let shared = workspace.content.get("workspace")?.get("dependencies")?.get(name)?;
        let path = path_in(shared).map(|path| join(&workspace.folder, &path));
        return path.or_else(|| patched(workspace, package_name(name, shared)));
    }
    let path = path_in(value).map(|path| join(&manifest.folder, &path));
    path.or_else(|| patched(workspace.unwrap_or(manifest), package_name(name, value)))
}

fn package_name<'a>(name: &'a str, value: &'a Value) -> &'a str {
    value.get("package").and_then(Value::as_str).unwrap_or(name)
}

/// `[patch.crates-io]` puts a package of the project in the place of a published one.
fn patched(workspace: &Manifest, package: &str) -> Option<String> {
    let registries = workspace.content.get("patch")?.as_table()?.values();
    let mut patches = registries.filter_map(Value::as_table).flatten();
    let (_, patch) = patches.find(|(name, value)| package_name(name, value) == package)?;
    Some(join(&workspace.folder, patch.get("path")?.as_str()?))
}

/// `a/c` for `../c` in `a/b`.
pub(crate) fn join(folder: &str, path: &str) -> String {
    let mut parts: Vec<&str> = folder.split('/').filter(|part| !part.is_empty()).collect();
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            part => parts.push(part),
        }
    }
    parts.join("/")
}

/// What of a manifest decides where paths lead, as a text to compare. A new version of
/// a dependency doesn't.
pub fn what_counts(_: &str, text: &str) -> String {
    let Ok(content) = text.parse::<Table>() else { return String::new() };
    let mut lines = Vec::new();
    let mut add = |place: &str, name: &str, value: &Value| {
        let of_place = ["path", "package", "workspace"].iter().filter_map(|key| value.get(key));
        lines.push(format!("{place} {name} {:?}", of_place.collect::<Vec<_>>()));
    };
    for (name, value) in dependencies_of(&content) {
        add("dependency", name, value);
    }
    let of_workspace = content.get("workspace").and_then(|one| one.get("dependencies"));
    let patches = content.get("patch").and_then(Value::as_table).into_iter();
    let lists = of_workspace.into_iter().chain(patches.flat_map(Table::values));
    for (name, value) in lists.filter_map(Value::as_table).flatten() {
        add("shared", name, value);
    }
    let package = content.get("package");
    let of_package = ["name", "build", "workspace"].iter().map(|key| package?.get(key));
    let targets = std::iter::once(&"lib").chain(&TARGETS).map(|key| content.get(*key));
    lines.extend(of_package.chain(targets).map(|value| format!("{value:?}")));
    lines.push(content.contains_key("workspace").to_string());
    lines.join("\n")
}
