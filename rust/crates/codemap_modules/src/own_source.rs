//! From the output of a build to the source behind it.

use std::path::{Path, PathBuf};
use std::rc::Rc;

use serde_json::Value;

use crate::json::{is_truthy, texts};
use crate::manifest::{Manifest, entry_of};
use crate::memo::Memo;
use crate::own_packages::{is_declaration, is_in_build_folder};
use crate::paths::{ends_with_one, extension, inside, is_in_folder, join, resolve};
use crate::tsconfig::Tsconfigs;

const TYPESCRIPT: [&str; 4] = [".ts", ".tsx", ".mts", ".cts"];
const JAVASCRIPT: [&str; 4] = [".js", ".jsx", ".mjs", ".cjs"];
/// The longer ones first.
const COMPILED: [&str; 9] =
    [".d.ts", ".d.mts", ".d.cts", ".js", ".cjs", ".mjs", ".jsx", ".cjsx", ".mjsx"];
/// What a build writes once for each kind of reader: `dist/esm`, `build/modern`.
pub(crate) const FORMAT_FOLDERS: [&str; 13] = [
    "esm",
    "cjs",
    "es",
    "mjs",
    "types",
    "dev",
    "prod",
    "development",
    "production",
    "modern",
    "legacy",
    "module",
    "commonjs",
];

type Files = Rc<[String]>;

pub(crate) struct OwnSources {
    root: PathBuf,
    tsconfigs: Rc<Tsconfigs>,
    compiled: Memo<(String, String), Files>,
}

/// The files that a package names for one subpath.
#[derive(Default)]
struct Targets {
    types: Option<String>,
    code: Option<String>,
    /// One declaration for files that the code has one by one.
    is_shared: bool,
}

impl OwnSources {
    pub(crate) fn new(root: &Path, tsconfigs: Rc<Tsconfigs>) -> Self {
        Self { root: root.to_owned(), tsconfigs, compiled: Memo::default() }
    }

    pub(crate) fn is_built(&self, package: &Manifest, path: &str) -> bool {
        ends_with_one(path, &COMPILED)
            && (is_in_build_folder(package, path)
                || self.compiled_from(package, path).iter().any(|source| source != path))
    }

    /// Only if there is no doubt: one file. `subpath` is an entry of `exports`, such
    /// as `./part`, or of `imports`, such as `#part`.
    pub(crate) fn source_of(
        &self,
        package: &Manifest,
        subpath: &str,
        conditions: &[&str],
    ) -> Option<String> {
        let Targets { types, code, is_shared } = targets_of(package, subpath, conditions);
        let compiled = code.as_ref().map(|code| self.compiled_from(package, code));
        if let Some(compiled) = compiled.filter(|compiled| !compiled.is_empty()) {
            return only_one(compiled.to_vec());
        }
        // A bundle can have any name, but a compiler names the types after the file.
        let mut found = match &code {
            Some(code) if !is_shared => self.same_named(package, code),
            _ => Vec::new(),
        };
        if let Some(types) = types.filter(|types| !self.is_hand_written(package, types)) {
            let mut typed = self.compiled_from(package, &types).to_vec();
            if typed.is_empty() {
                typed = self.same_named(package, &types);
            }
            if typed.is_empty() && is_declaration(&types) {
                return None;
            }
            found.append(&mut typed);
        }
        only_one(found)
    }

    /// The one source that `exports` names for people who work on the package:
    /// `"source": "./src/index.ts"`, under whatever condition.
    pub(crate) fn named_source_of(&self, package: &Manifest, subpath: &str) -> Option<String> {
        let (entry, star) = entry_of(package.field("exports")?, subpath);
        let paths = texts(entry?)
            .into_iter()
            .map(|file| join(&package.folder, &file.replace('*', star)))
            .filter(|path| {
                ends_with_one(path, &TYPESCRIPT)
                    && !is_declaration(path)
                    && is_in_folder(&package.folder, path)
                    && self.is_file(path)
            });
        only_one(paths.collect())
    }

    pub(crate) fn exported_by_deno(&self, package: &Manifest, subpath: &str) -> Option<String> {
        let (entry, _) = entry_of(package.field("exports")?, subpath);
        let path = join(&package.folder, entry?.as_str()?);
        (is_in_folder(&package.folder, &path) && self.is_file(&path)).then_some(path)
    }

    fn is_file(&self, path: &str) -> bool {
        codemap_disk::is_file(&self.root.join(path))
    }

    pub(crate) fn hand_written_types(&self, package: &Manifest, subpath: &str) -> Option<String> {
        let targets = targets_of(package, subpath, &["node", "import"]);
        targets.types.filter(|types| self.is_hand_written(package, types))
    }

    fn is_hand_written(&self, package: &Manifest, path: &str) -> bool {
        is_declaration(path) && self.is_file(path) && !is_in_build_folder(package, path)
    }

    fn compiled_from(&self, package: &Manifest, path: &str) -> Files {
        self.compiled.get(&(package.folder.clone(), path.to_owned()), || {
            self.files_named(&self.compiled_names(package, path)).into()
        })
    }

    /// By `outDir` and `rootDir` of the tsconfig.
    fn compiled_names(&self, package: &Manifest, path: &str) -> Vec<String> {
        let start = resolve(&self.root, &package.folder);
        let output = resolve(&self.root, without_extension(path));
        let sources = self.tsconfigs.sources_of(&start, &output);
        let below = |source: &PathBuf| {
            // The project itself is `""`.
            source.starts_with(&self.root).then(|| inside(&self.root, source).unwrap_or_default())
        };
        sources.iter().filter_map(below).collect()
    }

    fn same_named(&self, package: &Manifest, path: &str) -> Vec<String> {
        if !is_in_build_folder(package, path) && self.is_file(path) {
            return Vec::new();
        }
        self.files_named(&same_names(package, path))
    }

    /// Every file that an entry of the package could lead to, there or not.
    pub(crate) fn places_of(&self, package: &Manifest, subpath: &str) -> Vec<String> {
        let field = if is_private(subpath) { "imports" } else { "exports" };
        let exports = package.fields.get(field).filter(|entries| is_truthy(entries));
        let (files, star) = match exports {
            Some(exports) => {
                let (entry, star) = entry_of(exports, subpath);
                (entry.map_or_else(Vec::new, texts), star)
            }
            None if is_private(subpath) => (Vec::new(), ""),
            None if subpath == "." => {
                let fields =
                    [package.fields.get("main"), package.fields.get("module"), package.types()];
                (fields.into_iter().flatten().flat_map(texts).chain(["."]).collect(), "")
            }
            None => (vec![subpath], ""),
        };
        let paths = files.into_iter().map(|file| join(&package.folder, &file.replace('*', star)));
        paths
            .flat_map(|path| {
                let mut places = self.compiled_names(package, &path);
                places.extend(same_names(package, &path));
                places.insert(0, path);
                places
            })
            .collect()
    }

    fn files_named(&self, names: &[String]) -> Vec<String> {
        for extensions in [TYPESCRIPT, JAVASCRIPT] {
            let mut files: Vec<String> = Vec::new();
            let paths = names.iter().flat_map(|name| extensions.map(|end| format!("{name}{end}")));
            for path in paths {
                if !files.contains(&path) && !is_declaration(&path) && self.is_file(&path) {
                    files.push(path);
                }
            }
            if !files.is_empty() {
                return files;
            }
        }
        Vec::new()
    }
}

/// `#name` is an entry of `imports`, which the package has for itself.
fn is_private(subpath: &str) -> bool {
    subpath.starts_with('#')
}

/// By the usual places: `dist/esm/a.js` and `src/a.ts`. Without extensions.
fn same_names(package: &Manifest, path: &str) -> Vec<String> {
    let folder = &package.folder;
    let is_build = is_in_build_folder(package, path);
    let path = without_extension(path).trim_end_matches('/');
    let in_package = match folder.as_str() {
        "." => Some(path),
        // An import of `./` leaves a `/` at its end.
        folder => {
            path.strip_prefix(folder.trim_end_matches('/')).and_then(|rest| rest.strip_prefix('/'))
        }
    };
    let Some((first, rest)) = in_package.and_then(|path| path.split_once('/')) else {
        return Vec::new();
    };
    if matches!(first, ".." | "src") {
        return Vec::new();
    }
    let after_format = rest.split_once('/').filter(|(part, _)| FORMAT_FOLDERS.contains(part));
    let mut names = Vec::new();
    for name in std::iter::once(rest).chain(after_format.map(|(_, rest)| rest)) {
        names.push(join(&join(folder, "src"), name));
        if is_build {
            names.push(join(folder, name));
        }
    }
    names
}

fn without_extension(path: &str) -> &str {
    COMPILED.iter().find_map(|end| path.strip_suffix(end)).unwrap_or(path)
}

fn only_one(mut paths: Vec<String>) -> Option<String> {
    let first = paths.pop()?;
    paths.iter().all(|path| *path == first).then_some(first)
}

fn targets_of(package: &Manifest, subpath: &str, conditions: &[&str]) -> Targets {
    let folder = &package.folder;
    let path_of = |target: Option<&Value>, star: &str| {
        let path = join(folder, &target?.as_str()?.replace('*', star));
        (is_in_folder(folder, &path)
            && (ends_with_one(&path, &COMPILED) || extension(&path).is_empty()))
        .then_some(path)
    };
    if is_private(subpath) {
        // Without `./`, it is another package.
        let is_file =
            |target: &&Value| target.as_str().is_some_and(|target| target.starts_with("./"));
        let (entry, star) =
            package.field("imports").map_or((None, ""), |imports| entry_of(imports, subpath));
        let code = entry.and_then(|entry| select_target(entry, conditions, false));
        return Targets { code: path_of(code.filter(is_file), star), ..Targets::default() };
    }
    let Some(exports) = package.field("exports") else {
        if subpath != "." {
            let subpath = Value::from(subpath);
            return Targets { code: path_of(Some(&subpath), ""), ..Targets::default() };
        }
        let main = package.fields.get("main");
        let is_require = conditions.contains(&"require");
        let code = if is_require { main } else { package.field("module").or(main) };
        let types = path_of(package.types(), "");
        return Targets { types, code: path_of(code, ""), is_shared: false };
    };
    let (entry, star) = entry_of(exports, subpath);
    let typed = entry.and_then(|entry| select_target(entry, conditions, true));
    let code = entry.and_then(|entry| select_target(entry, conditions, false));
    let has_star = |target: Option<&Value>| {
        target.and_then(Value::as_str).is_some_and(|target| target.contains('*'))
    };
    Targets {
        types: path_of(typed, star),
        code: path_of(code, star),
        is_shared: has_star(typed) && !has_star(code),
    }
}

/// `Some(null)` means that the package forbids it.
pub(crate) fn select_target<'a>(
    entry: &'a Value,
    conditions: &[&str],
    for_types: bool,
) -> Option<&'a Value> {
    match entry {
        Value::String(_) | Value::Null => Some(entry),
        Value::Array(items) => {
            items.iter().find_map(|item| select_target(item, conditions, for_types))
        }
        Value::Object(fields) => fields
            .iter()
            .filter(|(condition, _)| {
                let condition = condition.as_str();
                condition == "default"
                    || conditions.contains(&condition)
                    || (for_types && condition == "types")
            })
            .find_map(|(_, value)| select_target(value, conditions, for_types)),
        _ => None,
    }
}
