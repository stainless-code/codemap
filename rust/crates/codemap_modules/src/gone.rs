//! Which imports mean a file that isn't there any more. Nothing resolves them,
//! so this compares where they could have led.

use std::cell::{OnceCell, RefCell};
use std::path::Path;
use std::rc::Rc;

use codemap_text::is_deno_config;
use indexmap::IndexSet;
use rustc_hash::FxHashSet;
use serde_json::Value;

use crate::Modules;
use crate::deno::{self, Mapped};
use crate::framework_names;
use crate::json::{self, Object};
use crate::memo::Memo;
use crate::paths::{extension, folder_of, folders_up_from, inside, join};
use crate::specifier::{is_built_in, is_relative, package_name};
use crate::workspaces::workspace_folders;

const EXTENSIONS: [&str; 9] =
    [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const SCRIPT_PARTS: [&str; 4] = [".astro", ".mdx", ".svelte", ".vue"];

/// How an import may load its file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Loads {
    /// `import`, or `require` as well.
    Both,
    OnlyImport,
}

pub struct GonePaths<'a> {
    modules: &'a Modules,
    /// With what an import of each would say.
    gone: Vec<(String, String)>,
    packages: OnceCell<ProjectPackages>,
    installed: OnceCell<FxHashSet<String>>,
    /// The `imports` of the nearest `package.json`, by folder.
    private: Memo<String, Option<Rc<PrivateImports>>>,
    unmappable: RefCell<IndexSet<String>>,
}

struct PrivateImports {
    folder: String,
    imports: Option<Object>,
}

#[derive(Default)]
struct ProjectPackages {
    /// Those with the longest names first.
    packages: Vec<Package>,
    dependencies: FxHashSet<String>,
}

struct Package {
    name: String,
    /// Empty for the project itself.
    folder: String,
    main: Option<String>,
    exports: Option<Value>,
}

/// Where an import could lead, and whether that is all.
struct Candidates {
    paths: Vec<String>,
    is_explained: bool,
}

impl Modules {
    pub fn gone_paths(&self, gone: &[String]) -> GonePaths<'_> {
        let stem = |path: &String| without_extension(path.trim_end_matches('/')).to_owned();
        GonePaths {
            modules: self,
            gone: gone.iter().map(|path| (path.clone(), stem(path))).collect(),
            packages: OnceCell::new(),
            installed: OnceCell::new(),
            private: Memo::default(),
            unmappable: RefCell::default(),
        }
    }
}

impl GonePaths<'_> {
    /// The gone file, or the gone folder around it, that an import can mean.
    pub fn meant_by(&self, importer: &str, specifier: &str, loads: Loads) -> Option<&str> {
        let candidates = self.candidates(importer, specifier, loads);
        for path in &candidates.paths {
            let index = join(path, "index");
            let forms = [without_extension(path), without_extension(&index)];
            for (gone, stem) in &self.gone {
                // Not the other way round: a deleted file isn't the package around it.
                let is_meant = |form: &str| {
                    form.strip_prefix(&**stem)
                        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
                };
                if forms.iter().any(|form| is_meant(form)) {
                    return Some(gone);
                }
            }
        }
        let extension = extension(importer).to_lowercase();
        let is_code = SCRIPT_PARTS.contains(&&*extension)
            || extension != ".json" && EXTENSIONS.contains(&&*extension);
        if !candidates.is_explained
            && is_code
            && !self.is_of_library(specifier)
            && !candidates.paths.iter().any(|path| self.is_on_disk(path))
        {
            self.unmappable.borrow_mut().insert(format!("{specifier} ({importer})"));
        }
        None
    }

    /// Imports of which nobody knows where they should lead: `~/a (src/b.ts)`.
    pub fn into_unmappable(self) -> Vec<String> {
        self.unmappable.into_inner().into_iter().collect()
    }

    fn candidates(&self, importer: &str, specifier: &str, loads: Loads) -> Candidates {
        let explained = |paths| Candidates { paths, is_explained: true };
        let folder = folder_of(importer);
        if is_relative(specifier) {
            let path = join(folder, specifier);
            let is_outside = path == ".." || path.starts_with("../");
            return explained(if is_outside { Vec::new() } else { vec![path] });
        }
        let by_deno = self.modules.resolver.packages().mapped_by_deno(importer, specifier);
        let (specifier, is_by_deno) = match &by_deno {
            Some(Mapped::Place(path)) => return explained(vec![path.clone()]),
            Some(Mapped::Package(name)) => (&**name, true),
            Some(Mapped::Elsewhere) => return explained(Vec::new()),
            None => (specifier, false),
        };
        let root = &self.modules.root;
        let file = root.join(importer);
        let tsconfigs = self.modules.resolver.tsconfigs();
        let mut conditions = vec!["node".to_owned(), "import".to_owned()];
        if loads == Loads::Both {
            conditions.push("require".to_owned());
        }
        conditions.extend_from_slice(&tsconfigs.conditions_for(&file));
        let mappings = tsconfigs.all_mappings_for(&file);
        let in_project = |paths: Vec<String>| -> Vec<String> {
            paths.iter().filter_map(|path| inside(root, Path::new(path))).collect()
        };
        let mapped = mappings.iter().map(|mapping| mapping.mapped(specifier));
        let aliased =
            in_project(mapped.into_iter().find(|paths| !paths.is_empty()).unwrap_or_default());

        let named =
            framework_names::places_of(self.modules.resolver.packages(), importer, specifier);
        if aliased.is_empty() && !named.is_empty() {
            return explained(named);
        }
        if specifier.starts_with('#') {
            let resolver = &self.modules.resolver;
            // The source behind a build is gone, not the build.
            let own = resolver.packages().own_package_json(folder);
            let sources = own.map(|package| resolver.sources().places_of(&package, specifier));
            if let Some(package) = self.private_imports(folder)
                && let Some(imports) = &package.imports
            {
                let targets = matching_targets(imports, specifier, &conditions);
                if !targets.is_empty() {
                    let place = |target: &String| join(&package.folder, without_dot(target));
                    let named = targets.iter().map(place);
                    return explained(named.chain(sources.unwrap_or_default()).collect());
                }
            }
            return Candidates { is_explained: !aliased.is_empty(), paths: aliased };
        }
        if !aliased.is_empty() {
            return explained(aliased);
        }
        for package in &self.project_packages().packages {
            let rest = specifier.strip_prefix(&*package.name);
            if let Some(rest) = rest.filter(|rest| rest.is_empty() || rest.starts_with('/')) {
                return explained(package.places(rest.trim_start_matches('/'), &conditions));
            }
        }
        let from_base = mappings.iter().filter_map(|mapping| mapping.place_below_base(specifier));
        Candidates { paths: in_project(from_base.collect()), is_explained: is_by_deno }
    }

    fn private_imports(&self, folder: &str) -> Option<Rc<PrivateImports>> {
        self.private.get(folder, || {
            let folder =
                folders_up_from(folder).take_while(|folder| *folder != "/").find(|folder| {
                    codemap_disk::exists(&self.modules.root.join(folder).join("package.json"))
                })?;
            let imports = self.read_manifest(folder).and_then(|mut manifest| {
                match manifest.shift_remove("imports") {
                    Some(Value::Object(imports)) => Some(imports),
                    _ => None,
                }
            });
            Some(Rc::new(PrivateImports { folder: folder.to_owned(), imports }))
        })
    }

    /// With comments and trailing commas, because nobody else has to like it.
    fn read_manifest(&self, folder: &str) -> Option<Object> {
        let root = &self.modules.root;
        let bytes = codemap_disk::read(&root.join(folder).join("package.json")).ok();
        let fields = bytes.and_then(|bytes| {
            let text = String::from_utf8_lossy(&bytes);
            json::parse_object(&json::without_comments_and_trailing_commas(&text))
        });
        deno::add_to_manifest(root, folder, fields)
    }

    fn is_of_library(&self, specifier: &str) -> bool {
        let name = package_name(specifier);
        is_built_in(specifier)
            || specifier.starts_with("bun:")
            || self.project_packages().dependencies.contains(name)
            || self.installed().contains(name)
    }

    fn installed(&self) -> &FxHashSet<String> {
        self.installed.get_or_init(|| {
            let modules = self.modules.root.join("node_modules");
            let mut names = FxHashSet::default();
            for name in folder_names(&modules) {
                if name.starts_with('@') {
                    let inner = folder_names(&modules.join(&name));
                    names.extend(inner.iter().map(|inner| format!("{name}/{inner}")));
                } else {
                    names.insert(name);
                }
            }
            names
        })
    }

    /// Every package of the project, also in folders of no workspace.
    fn project_packages(&self) -> &ProjectPackages {
        self.packages.get_or_init(|| {
            let mut found = ProjectPackages::default();
            let mut seen = FxHashSet::default();
            let root = &self.modules.root;
            let mut open = vec![String::new()];
            while let Some(folder) = open.pop() {
                let Ok(entries) = codemap_disk::read_dir(&root.join(&folder)) else { continue };
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let is_folder = entry.file_type().is_ok_and(|kind| kind.is_dir());
                    let is_manifest = name == "package.json" || is_deno_config(&name);
                    if !is_folder && is_manifest && seen.insert(folder.clone()) {
                        found.add(&folder, self.read_manifest(&folder));
                    } else if is_folder && !matches!(&*name, "node_modules" | ".git") {
                        open.push(if folder.is_empty() {
                            name
                        } else {
                            format!("{folder}/{name}")
                        });
                    }
                }
            }
            for folder in workspace_folders(root) {
                if seen.insert(folder.clone()) {
                    found.add(&folder, self.read_manifest(&folder));
                }
            }
            found.packages.sort_by_key(|package| std::cmp::Reverse(package.name.len()));
            found
        })
    }

    fn is_on_disk(&self, path: &str) -> bool {
        let is_there = |path: &str| codemap_disk::exists(&self.modules.root.join(path));
        is_there(path)
            || EXTENSIONS.iter().any(|end| {
                is_there(&format!("{path}{end}")) || is_there(&format!("{path}/index{end}"))
            })
    }
}

impl ProjectPackages {
    fn add(&mut self, folder: &str, manifest: Option<Object>) {
        let Some(manifest) = manifest else { return };
        for field in crate::manifest::DEPENDENCY_FIELDS {
            let names = manifest.get(field).and_then(Value::as_object);
            self.dependencies.extend(names.into_iter().flat_map(Object::keys).cloned());
        }
        let bundled = manifest.get("bundledDependencies").and_then(json::text_list);
        self.dependencies.extend(bundled.into_iter().flatten());
        let text = |field: &str| manifest.get(field).and_then(Value::as_str).map(str::to_owned);
        if let Some(name) = text("name") {
            self.packages.push(Package {
                name,
                folder: folder.to_owned(),
                main: text("main"),
                exports: manifest.get("exports").cloned(),
            });
        }
    }
}

impl Package {
    /// Where `rest` in the package may be.
    fn places(&self, rest: &str, conditions: &[String]) -> Vec<String> {
        let place = |target: &str| join(&self.folder, without_dot(target));
        let itself = if rest.is_empty() { self.folder.clone() } else { join(&self.folder, rest) };
        let exported = self.exported(rest, conditions);
        let main = self.main.as_ref().filter(|_| exported.is_empty() && rest.is_empty());
        let named = exported.iter().chain(main).map(|target| place(target));
        std::iter::once(itself).chain(named).collect()
    }

    fn exported(&self, rest: &str, conditions: &[String]) -> Vec<String> {
        let Some(exports) = &self.exports else { return Vec::new() };
        match exports.as_object().filter(|exports| exports.keys().any(|key| key.starts_with('.'))) {
            Some(exports) => {
                let key = if rest.is_empty() { ".".to_owned() } else { format!("./{rest}") };
                matching_targets(exports, &key, conditions)
            }
            None if rest.is_empty() => targets(exports, conditions),
            None => Vec::new(),
        }
    }
}

/// By the key itself, or by the one with the longest start before its `*`.
fn matching_targets(entries: &Object, key: &str, conditions: &[String]) -> Vec<String> {
    if let Some(entry) = entries.get(key) {
        return targets(entry, conditions);
    }
    let mut best: Option<(usize, &str, &Value)> = None;
    for (pattern, entry) in entries {
        let Some((before, after)) = pattern.split_once('*') else { continue };
        let star = key.strip_prefix(before).and_then(|rest| rest.strip_suffix(after));
        if let Some(star) = star
            && best.is_none_or(|(length, ..)| before.len() > length)
        {
            best = Some((before.len(), star, entry));
        }
    }
    let Some((_, star, entry)) = best else { return Vec::new() };
    targets(entry, conditions).iter().map(|target| target.replacen('*', star, 1)).collect()
}

/// Which one it is depends on their order and on the files that exist. More
/// than one does no harm here.
fn targets(entry: &Value, conditions: &[String]) -> Vec<String> {
    match entry {
        Value::String(target) => vec![target.clone()],
        Value::Array(entries) => {
            entries.iter().flat_map(|entry| targets(entry, conditions)).collect()
        }
        Value::Object(entries) => entries
            .iter()
            .filter(|(condition, _)| *condition == "default" || conditions.contains(condition))
            .flat_map(|(_, entry)| targets(entry, conditions))
            .collect(),
        _ => Vec::new(),
    }
}

fn without_dot(target: &str) -> &str {
    target.strip_prefix("./").unwrap_or(target)
}

fn without_extension(path: &str) -> &str {
    let is_declaration = [".d.ts", ".d.mts", ".d.cts"].iter().find(|end| {
        path.len() >= end.len()
            && path.is_char_boundary(path.len() - end.len())
            && path[path.len() - end.len()..].eq_ignore_ascii_case(end)
    });
    if let Some(end) = is_declaration {
        return &path[..path.len() - end.len()];
    }
    let end = extension(path);
    if EXTENSIONS.contains(&&*end.to_lowercase()) { &path[..path.len() - end.len()] } else { path }
}

/// Folders and links, which may lead to one.
fn folder_names(folder: &Path) -> Vec<String> {
    let entries = codemap_disk::read_dir(folder).into_iter().flatten().flatten();
    entries
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir() || kind.is_symlink()))
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_extension_says_nothing_about_the_import() {
        for (path, stem) in [
            ("a/b.d.ts", "a/b"),
            ("a/b.TSX", "a/b"),
            ("a/b.css", "a/b.css"),
            ("a/b", "a/b"),
            ("ä", "ä"),
        ] {
            assert_eq!(without_extension(path), stem);
        }
    }

    #[test]
    fn a_pattern_with_a_longer_start_goes_first() {
        let imports = json::parse_object(
            r##"{"#a/*": "./src/*.ts", "#a/b/*": {"import": "./b/*.ts", "browser": "./c.ts"}}"##,
        )
        .unwrap();
        let conditions = ["import".to_owned()];
        assert_eq!(matching_targets(&imports, "#a/b/c", &conditions), ["./b/c.ts"]);
        assert_eq!(matching_targets(&imports, "#a/x", &conditions), ["./src/x.ts"]);
        assert_eq!(matching_targets(&imports, "#x", &conditions), [""; 0]);
    }
}
