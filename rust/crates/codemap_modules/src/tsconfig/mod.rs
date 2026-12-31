//! What a tsconfig says about imports: `paths`, conditions, and which source
//! file an output comes from. TypeScript's rules, not oxc's: oxc-resolver
//! applies no `paths` to a file that no tsconfig includes.

mod file;
mod inclusion;
mod vite;

use std::cell::OnceCell;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use indexmap::IndexSet;
use oxc_resolver::ResolveOptions;
use rustc_hash::FxHashSet;
use serde_json::Value;

use crate::door::Resolver;
use crate::json::text_list;
use crate::memo::Memo;
use crate::moved::{Moved, follow};
use crate::paths::{ends_with_one, inside, real_path, resolve, text, with_slashes};
use crate::specifier::is_relative;
use file::{FileLists, Options, PathMap, TsconfigFile};
use inclusion::Inclusion;
pub(crate) use vite::aliases_in;

const CONFIG_FOLDER: &str = "${configDir}";

/// Which tsconfig says how the imports of a file are meant.
#[derive(Clone, Debug)]
pub enum Tsconfig {
    /// The nearest one above the file, with the ones it refers to.
    Nearest,
    /// This one for all files. An absolute path.
    File(PathBuf),
    None,
}

pub(crate) type Conditions = Rc<[String]>;

#[derive(Default)]
struct Merged {
    paths: Option<Rc<PathMap>>,
    paths_folder: PathBuf,
    base_url: Option<String>,
    conditions: Option<Conditions>,
    lists: FileLists,
    options: Options,
}

pub(crate) struct Mapping {
    paths: PathMap,
    base_url: Option<PathBuf>,
}

struct Project {
    path: PathBuf,
    conditions: Conditions,
}

/// The options about JSX, as a tsconfig writes them.
#[derive(Debug, Default)]
pub struct Jsx {
    /// `react`, `react-jsx`, `preserve` …
    pub mode: Option<String>,
    pub factory: Option<String>,
    pub fragment: Option<String>,
    /// `jsxImportSource`
    pub import_source: Option<String>,
    /// `reactNamespace`
    pub namespace: Option<String>,
}

pub(crate) struct Tsconfigs {
    setting: Tsconfig,
    moved: Rc<[Moved]>,
    files: Memo<PathBuf, Option<Rc<TsconfigFile>>>,
    merged: Memo<PathBuf, Rc<Merged>>,
    mappings: Memo<PathBuf, Rc<Mapping>>,
    applicable: Memo<PathBuf, Rc<[Rc<Mapping>]>>,
    of_vite: Memo<PathBuf, Rc<[Rc<Mapping>]>>,
    nearest: Memo<PathBuf, Option<PathBuf>>,
    projects: Memo<PathBuf, Rc<[Rc<Project>]>>,
    /// Of a tsconfig, if it is the same for all of its files.
    shared_conditions: Memo<PathBuf, Option<Conditions>>,
    own_conditions: Memo<PathBuf, Conditions>,
    inclusions: Memo<PathBuf, Rc<Inclusion>>,
    package_bases: Memo<(PathBuf, String), Option<PathBuf>>,
    package_resolver: OnceCell<Resolver>,
}

impl Tsconfigs {
    pub(crate) fn new(setting: Tsconfig, moved: Rc<[Moved]>) -> Self {
        Self {
            setting,
            moved,
            files: Memo::default(),
            merged: Memo::default(),
            mappings: Memo::default(),
            applicable: Memo::default(),
            of_vite: Memo::default(),
            nearest: Memo::default(),
            projects: Memo::default(),
            shared_conditions: Memo::default(),
            own_conditions: Memo::default(),
            inclusions: Memo::default(),
            package_bases: Memo::default(),
            package_resolver: OnceCell::new(),
        }
    }

    /// In the order in which they are tried.
    pub(crate) fn mappings_for(&self, file: &Path) -> Vec<Rc<Mapping>> {
        match &self.setting {
            Tsconfig::None => Vec::new(),
            Tsconfig::File(path) => vec![self.mapping_of(path)],
            Tsconfig::Nearest => {
                let mut mappings = Vec::new();
                if let Some(path) = self.nearest_to(folder(file)) {
                    mappings.extend_from_slice(&self.mappings_beside(&path));
                    mappings.extend(self.referenced_mappings(&path, file));
                }
                mappings.extend_from_slice(&self.vite_mappings(folder(file)));
                mappings
            }
        }
    }

    /// Also those of the tsconfigs further above.
    pub(crate) fn all_mappings_for(&self, file: &Path) -> Vec<Rc<Mapping>> {
        let nearest = match self.setting {
            Tsconfig::Nearest => self.nearest_to(folder(file)),
            _ => return self.mappings_for(file),
        };
        let above = |path: &PathBuf| self.nearest_to(folder(path).parent()?);
        let mut mappings: Vec<_> = std::iter::successors(nearest.clone(), above)
            .flat_map(|path| self.mappings_beside(&path).to_vec())
            .collect();
        mappings.extend(nearest.iter().flat_map(|path| self.referenced_mappings(path, file)));
        mappings.extend_from_slice(&self.vite_mappings(folder(file)));
        mappings
    }

    /// Whether `paths` of a tsconfig above the file mean an import. A `*` alone
    /// means every import, and so none.
    pub(crate) fn is_alias(&self, file: &Path, specifier: &str) -> bool {
        self.all_mappings_for(file).iter().any(|mapping| {
            mapping.pattern_for(specifier).is_some_and(|(pattern, ..)| pattern != "*")
        })
    }

    pub(crate) fn has_alias_into_project(&self, file: &Path, specifier: &str) -> bool {
        let is_own = |target: &String| {
            !Path::new(target).components().any(|part| part.as_os_str() == "node_modules")
        };
        self.is_alias(file, specifier)
            && self
                .all_mappings_for(file)
                .iter()
                .any(|mapping| mapping.mapped(specifier).iter().any(is_own))
    }

    fn mappings_beside(&self, path: &Path) -> Rc<[Rc<Mapping>]> {
        self.applicable.get(path, || {
            self.with_siblings(path).iter().map(|path| self.mapping_of(path)).collect()
        })
    }

    /// Nuxt refers to configs in `.nuxt`, and TypeScript itself never looks for
    /// `.vue` files in their `include`.
    /// <https://nuxt.com/docs/4.x/directory-structure/tsconfig>
    fn referenced_mappings(&self, path: &Path, file: &Path) -> Vec<Rc<Mapping>> {
        self.references_of(path)
            .iter()
            .filter(|reference| folder(reference) != folder(path))
            .filter(|reference| self.includes(reference, file))
            .map(|reference| self.mapping_of(reference))
            .collect()
    }

    pub(crate) fn conditions_for(&self, file: &Path) -> Conditions {
        let path = match &self.setting {
            Tsconfig::None => None,
            Tsconfig::File(path) => {
                return self.merged_of(path).conditions.clone().unwrap_or_default();
            }
            Tsconfig::Nearest => self.nearest_to(folder(file)),
        };
        let Some(path) = path else {
            return Conditions::default();
        };
        let shared = self.shared_conditions.get(path.as_path(), || {
            let projects = self.projects_from(&path);
            let first = &projects.first()?.conditions;
            projects.iter().all(|project| project.conditions == *first).then(|| Rc::clone(first))
        });
        shared.unwrap_or_else(|| {
            self.own_conditions.get(file, || self.conditions_of_owner(&path, file))
        })
    }

    fn conditions_of_owner(&self, path: &Path, file: &Path) -> Conditions {
        if let Some(owner) = self.owner_of(path, file) {
            return Rc::clone(&owner.conditions);
        }
        self.with_siblings(path)
            .iter()
            .find_map(|config| self.merged_of(config).conditions.clone())
            .unwrap_or_default()
    }

    fn owner_of(&self, path: &Path, file: &Path) -> Option<Rc<Project>> {
        self.projects_from(path).iter().find(|project| self.includes(&project.path, file)).cloned()
    }

    /// Whether an import that brings only types stays in the output.
    pub(crate) fn keeps_type_imports(&self, file: &Path) -> bool {
        self.configs_for(file)
            .iter()
            .map(|config| self.merged_of(config))
            .find(|merged| merged.options.speak_of_type_imports())
            .is_some_and(|merged| merged.options.keep_type_imports())
    }

    /// Without a tsconfig, nobody knows how the file gets to run.
    pub(crate) fn drop_unused_imports(&self, file: &Path) -> bool {
        !self.configs_for(file).is_empty() && !self.keeps_type_imports(file)
    }

    /// Whether a tsconfig for files in this folder has `moduleSuffixes`.
    pub(crate) fn has_suffixes(&self, folder: &Path) -> bool {
        let nearest = match &self.setting {
            Tsconfig::None => None,
            Tsconfig::File(path) => Some(path.clone()),
            Tsconfig::Nearest => self.nearest_to(folder),
        };
        nearest.is_some_and(|nearest| {
            let projects = self.projects_from(&nearest);
            let configs = projects.iter().map(|project| project.path.clone());
            configs.chain(self.with_siblings(&nearest)).any(|config| {
                self.merged_of(&config)
                    .options
                    .module_suffixes
                    .as_ref()
                    .is_some_and(Value::is_array)
            })
        })
    }

    /// `moduleSuffixes`, if they say anything.
    pub(crate) fn suffixes_for(&self, file: &Path) -> Option<Rc<[String]>> {
        let configs = self.configs_for(file);
        let said = configs.iter().find_map(|config| {
            self.merged_of(config).options.module_suffixes.as_ref().map(text_list)
        });
        said.flatten()
            .filter(|suffixes| suffixes.iter().any(|suffix| !suffix.is_empty()))
            .map(Into::into)
    }

    /// How JSX in the file is compiled.
    pub(crate) fn jsx_for(&self, file: &Path) -> Jsx {
        let configs = self.configs_for(file);
        let mut all = configs.iter().map(|config| self.merged_of(config));
        let merged = all.find(|merged| merged.options.jsx.is_some());
        let Some(options) = merged.as_ref().map(|merged| &merged.options) else {
            return Jsx::default();
        };
        let text = |option: &Option<Value>| Some(option.as_ref()?.as_str()?.to_owned());
        Jsx {
            mode: text(&options.jsx),
            factory: text(&options.jsx_factory),
            fragment: text(&options.jsx_fragment_factory),
            import_source: text(&options.jsx_import_source),
            namespace: text(&options.react_namespace),
        }
    }

    pub(crate) fn refuses_unused_locals(&self, file: &Path) -> bool {
        let is_set = |config: &PathBuf| {
            self.merged_of(config).options.no_unused_locals == Some(Value::Bool(true))
        };
        self.configs_for(file).iter().any(is_set)
    }

    /// The config that includes the file, or else those beside each other.
    fn configs_for(&self, file: &Path) -> Vec<PathBuf> {
        match &self.setting {
            Tsconfig::None => Vec::new(),
            Tsconfig::File(path) => vec![path.clone()],
            Tsconfig::Nearest => self.nearest_to(folder(file)).map_or_else(Vec::new, |path| {
                self.owner_of(&path, file)
                    .map_or_else(|| self.with_siblings(&path), |owner| vec![owner.path.clone()])
            }),
        }
    }

    /// Where the source of `output` is, both without their extension.
    pub(crate) fn sources_of(&self, start: &Path, output: &Path) -> Vec<PathBuf> {
        let configs = match &self.setting {
            Tsconfig::None => Vec::new(),
            Tsconfig::File(path) => vec![path.clone()],
            Tsconfig::Nearest => self.nearest_to(start).map_or_else(Vec::new, |path| {
                self.projects_from(&path).iter().map(|project| project.path.clone()).collect()
            }),
        };
        configs.iter().flat_map(|config| self.sources_by(config, output)).collect()
    }

    fn sources_by(&self, config: &Path, output: &Path) -> Vec<PathBuf> {
        let merged = self.merged_of(config);
        let Options { root_dir, composite, out_dir, declaration_dir, .. } = &merged.options;
        let own = folder(config);
        let place = |option: &Option<Value>| {
            option.as_ref()?.as_str().map(|option| resolve(own, fill(option, own)))
        };
        let is_composite = *composite == Some(Value::Bool(true));
        let Some(sources) = place(root_dir).or_else(|| is_composite.then(|| own.to_owned())) else {
            return Vec::new();
        };
        [out_dir, declaration_dir]
            .into_iter()
            .filter_map(place)
            .filter_map(|folder| Some(resolve(&sources, output.strip_prefix(folder).ok()?)))
            .collect()
    }

    /// These configs and all that they extend or refer to, by their real paths.
    /// Also those that are missing.
    pub(crate) fn inputs_of(&self, configs: Vec<PathBuf>) -> Vec<PathBuf> {
        let mut inputs = IndexSet::new();
        let mut open = configs;
        while let Some(path) = open.pop() {
            if !inputs.insert(real_path(&path)) {
                continue;
            }
            if let Some(file) = self.read(&path) {
                open.extend(self.bases_of(&path, &file));
            }
            if matches!(self.setting, Tsconfig::Nearest) {
                open.extend(self.references_of(&path));
            }
        }
        inputs.into_iter().collect()
    }

    /// Those of `inputs_of` that aren't there.
    pub(crate) fn missing_inputs_for(&self, files: impl Iterator<Item = PathBuf>) -> Vec<PathBuf> {
        let configs: IndexSet<PathBuf> = match &self.setting {
            Tsconfig::None => IndexSet::new(),
            Tsconfig::File(path) => IndexSet::from([path.clone()]),
            Tsconfig::Nearest => files.filter_map(|file| self.nearest_to(folder(&file))).collect(),
        };
        let mut inputs = self.inputs_of(configs.into_iter().collect());
        inputs.retain(|input| !codemap_disk::is_file(input));
        inputs
    }

    fn read(&self, path: &Path) -> Option<Rc<TsconfigFile>> {
        self.files.get(path, || TsconfigFile::read(path).map(Rc::new))
    }

    fn bases_of(&self, path: &Path, file: &TsconfigFile) -> Vec<PathBuf> {
        file.extends.iter().filter_map(|base| self.resolve_base(folder(path), base)).collect()
    }

    fn resolve_base(&self, folder: &Path, base: &str) -> Option<PathBuf> {
        let specifier = base.replace('\\', "/");
        if Path::new(&specifier).has_root() || is_relative(&specifier) {
            // TypeScript prefers `<path>.json` over a folder with the same name.
            let path = resolve(folder, &specifier);
            if is_json(&path) {
                return Some(path);
            }
            let with_json = PathBuf::from(format!("{}.json", text(&path)));
            return Some(if !codemap_disk::is_file(&with_json) && codemap_disk::is_file(&path) {
                path
            } else {
                with_json
            });
        }
        self.package_bases.get(&(folder.to_owned(), specifier.clone()), || {
            let resolver = self.package_resolver.get_or_init(|| {
                Resolver::new(ResolveOptions {
                    extensions: vec![".json".into()],
                    main_fields: vec!["tsconfig".into()],
                    main_files: vec!["tsconfig.json".into()],
                    condition_names: vec!["node".into(), "require".into()],
                    ..ResolveOptions::default()
                })
            });
            let found = resolver.resolve(folder, &specifier).ok()?;
            Some(follow(found.full_path(), &self.moved))
        })
    }

    fn references_of(&self, path: &Path) -> Vec<PathBuf> {
        let Some(file) = self.read(path) else {
            return Vec::new();
        };
        let place = |reference: &String| {
            let target = resolve(folder(path), reference);
            if is_json(&target) { target } else { target.join("tsconfig.json") }
        };
        file.references.iter().map(place).collect()
    }

    fn with_siblings(&self, path: &Path) -> Vec<PathBuf> {
        let is_sibling = |other: &PathBuf| other != path && folder(other) == folder(path);
        let siblings = self.references_of(path).into_iter().filter(is_sibling);
        std::iter::once(path.to_owned()).chain(siblings).collect()
    }

    fn merged_of(&self, path: &Path) -> Rc<Merged> {
        self.merged.get(path, || Rc::new(self.merge(path, &mut Vec::new())))
    }

    /// `active` holds the configs that led here, because they can go in circles.
    fn merge(&self, path: &Path, active: &mut Vec<PathBuf>) -> Merged {
        let own = folder(path);
        let mut merged = Merged { paths_folder: own.to_owned(), ..Merged::default() };
        let identity = real_path(path);
        let Some(file) = self.read(path) else {
            return merged;
        };
        if active.contains(&identity) {
            return merged;
        }
        active.push(identity);
        for base in self.bases_of(path, &file) {
            let inherited = self.merge(&base, active);
            merged.base_url = inherited.base_url.or(merged.base_url);
            if inherited.paths.is_some() {
                merged.paths = inherited.paths;
                merged.paths_folder = inherited.paths_folder;
            }
            merged.conditions = inherited.conditions.or(merged.conditions);
            merged.options = inherited.options.or(merged.options);
            merged.lists = inherited.lists.or(merged.lists);
        }
        active.pop();
        let absolute = |target: &str| {
            if target.starts_with(CONFIG_FOLDER) {
                target.to_owned()
            } else {
                text(&resolve(own, target))
            }
        };
        merged.base_url = file.base_url.as_deref().map(absolute).or(merged.base_url);
        merged.conditions = file.conditions.clone().or(merged.conditions);
        merged.lists = file.lists.map(absolute).or(merged.lists);
        merged.options = file.options.with_places(absolute).or(merged.options);
        // TypeScript replaces all `paths`, also with an empty map.
        if let Some(paths) = &file.paths {
            merged.paths = Some(Rc::clone(paths));
            own.clone_into(&mut merged.paths_folder);
        }
        merged
    }

    fn mapping_of(&self, path: &Path) -> Rc<Mapping> {
        self.mappings.get(path, || {
            let merged = self.merged_of(path);
            let own = folder(path);
            let base_url = merged.base_url.as_ref().map(|base| resolve(own, fill(base, own)));
            let start = base_url.as_ref().unwrap_or(&merged.paths_folder);
            let place = |target: &String| text(&resolve(start, fill(target, own)));
            let paths = merged.paths.iter().flat_map(|paths| paths.iter());
            let paths = paths
                .map(|(pattern, targets)| (pattern.clone(), targets.iter().map(place).collect()))
                .collect();
            Rc::new(Mapping { paths, base_url })
        })
    }

    pub(crate) fn nearest_to(&self, folder: &Path) -> Option<PathBuf> {
        self.nearest.get(folder, || {
            let path = folder.join("tsconfig.json");
            if codemap_disk::is_file(&path) {
                Some(path)
            } else {
                self.nearest_to(folder.parent()?)
            }
        })
    }

    /// The config, those it refers to, and the same for the next one above.
    fn projects_from(&self, path: &Path) -> Rc<[Rc<Project>]> {
        self.projects.get(path, || {
            let mut projects = Vec::new();
            self.visit_projects(path, &mut FxHashSet::default(), &mut projects);
            let above = folder(path).parent().and_then(|above| self.nearest_to(above));
            if let Some(above) = above {
                projects.extend(self.projects_from(&above).iter().cloned());
            }
            projects.into()
        })
    }

    fn visit_projects(
        &self,
        path: &Path,
        seen: &mut FxHashSet<PathBuf>,
        projects: &mut Vec<Rc<Project>>,
    ) {
        if !seen.insert(real_path(path)) {
            return;
        }
        let conditions = self.merged_of(path).conditions.clone().unwrap_or_default();
        projects.push(Rc::new(Project { path: path.to_owned(), conditions }));
        for reference in self.references_of(path) {
            self.visit_projects(&reference, seen, projects);
        }
    }

    fn includes(&self, config: &Path, file: &Path) -> bool {
        let inclusion = self.inclusions.get(config, || {
            let merged = self.merged_of(config);
            Rc::new(Inclusion::new(&merged.lists, &merged.options, folder(config)))
        });
        inclusion.has(file)
    }
}

impl Mapping {
    /// Where `paths` and `baseUrl` lead for an import, in this order.
    pub(crate) fn targets(&self, specifier: &str) -> Vec<String> {
        self.mapped(specifier).into_iter().chain(self.place_below_base(specifier)).collect()
    }

    /// Where `paths` lead.
    pub(crate) fn mapped(&self, specifier: &str) -> Vec<String> {
        if is_relative(specifier) {
            return Vec::new();
        }
        let Some((_, star, targets)) = self.pattern_for(specifier) else { return Vec::new() };
        targets.iter().map(|target| target.replacen('*', star, 1)).collect()
    }

    pub(crate) fn place_below_base(&self, specifier: &str) -> Option<String> {
        let base = self.base_url.as_ref().filter(|_| !is_relative(specifier))?;
        Some(text(&resolve(base, specifier)))
    }

    /// The pattern of `paths` that decides about an import.
    pub(crate) fn pattern<'a>(&'a self, specifier: &'a str) -> Option<&'a str> {
        self.pattern_for(specifier).map(|(pattern, ..)| pattern)
    }

    /// What the patterns with a `*` call the file at `path`, each with its
    /// pattern.
    pub(crate) fn names_of(&self, path: &str) -> Vec<(&str, String)> {
        let mut names = Vec::new();
        let path = with_slashes(path);
        for (pattern, targets) in &self.paths {
            let Some((before, after)) = pattern.split_once('*') else { continue };
            for target in targets {
                let target = with_slashes(target);
                let star = target
                    .split_once('*')
                    .and_then(|(start, end)| path.strip_prefix(start)?.strip_suffix(end));
                if let Some(star) = star.filter(|star| !star.is_empty()) {
                    names.push((pattern.as_str(), format!("{before}{star}{after}")));
                }
            }
        }
        names
    }

    pub(crate) fn name_below_base(&self, path: &Path) -> Option<String> {
        inside(self.base_url.as_ref()?, path)
    }

    /// The pattern, what its `*` stands for, and where it leads. TypeScript takes
    /// an exact one, else the one with the longest prefix.
    fn pattern_for<'a>(&'a self, specifier: &'a str) -> Option<(&'a str, &'a str, &'a [String])> {
        if let Some((pattern, targets)) = self.paths.iter().find(|(name, _)| name == specifier) {
            let star = if pattern.contains('*') { "*" } else { "" };
            return Some((pattern, star, targets));
        }
        let mut longest = None;
        let mut best = None;
        for (pattern, targets) in &self.paths {
            let Some((before, after)) = pattern.split_once('*') else {
                continue;
            };
            let star = specifier.strip_prefix(before).and_then(|rest| rest.strip_suffix(after));
            if let Some(star) = star
                && longest.is_none_or(|length| before.len() > length)
            {
                longest = Some(before.len());
                best = Some((pattern.as_str(), star, targets.as_slice()));
            }
        }
        best
    }
}

fn folder(path: &Path) -> &Path {
    path.parent().unwrap_or(path)
}

fn fill(target: &str, config_folder: &Path) -> String {
    target.replacen(CONFIG_FOLDER, &text(config_folder), 1)
}

fn is_json(path: &Path) -> bool {
    ends_with_one(&text(path), &[".json"])
}

#[cfg(test)]
mod tests {
    use std::fs;

    use serde::Deserialize;
    use serde_json::json;
    use tempfile::TempDir;

    use super::*;

    #[derive(Deserialize)]
    struct Case {
        own: Value,
        base: Value,
        /// Their places in the list of all files.
        files: Vec<usize>,
    }

    struct Folder {
        _parent: TempDir,
        root: PathBuf,
    }

    impl Folder {
        fn new(files: &[&str]) -> Self {
            let parent = tempfile::tempdir().unwrap();
            let root = dunce::canonicalize(parent.path()).unwrap().join("pro.ject");
            let folder = Self { _parent: parent, root };
            for file in files {
                folder.write(file, "");
            }
            folder
        }

        fn write(&self, path: &str, text: &str) {
            let path = self.root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }

        fn conditions(&self, file: &str) -> Vec<String> {
            nearest().conditions_for(&self.root.join(file)).to_vec()
        }
    }

    fn nearest() -> Tsconfigs {
        Tsconfigs::new(Tsconfig::Nearest, Rc::default())
    }

    /// `rust/tasks/tsconfig-files.ts` has asked TypeScript.
    #[test]
    fn a_tsconfig_has_the_files_that_typescript_finds() {
        let mut lines = include_str!("../../tests/files-of-tsconfigs.jsonl").split_terminator('\n');
        let files: Vec<&str> = serde_json::from_str(lines.next().unwrap()).unwrap();
        let folder = Folder::new(&files);
        let root = json!({
            "files": [],
            "references": [{ "path": "./tsconfig.app.json" }],
            "compilerOptions": { "customConditions": ["out"] },
        });
        folder.write("tsconfig.json", &root.to_string());
        let mut wrong = Vec::new();
        for line in lines {
            let Case { mut own, base, files: should } = serde_json::from_str(line).unwrap();
            own["extends"] = json!("./configs/base.json");
            own["compilerOptions"]["customConditions"] = json!(["in"]);
            folder.write("tsconfig.app.json", &own.to_string());
            folder.write("configs/base.json", &base.to_string());
            let tsconfigs = nearest();
            let is_in = |file: &str| *tsconfigs.conditions_for(&folder.root.join(file)) == ["in"];
            let is: Vec<&str> = files.iter().copied().filter(|file| is_in(file)).collect();
            let should: Vec<&str> = should.iter().map(|&at| files[at]).collect();
            if is != should {
                wrong.push(format!("{line}\n  is     {is:?}\n  should {should:?}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn a_file_of_no_project_has_the_conditions_of_the_nearest_tsconfig() {
        let folder = Folder::new(&["src/a.ts", "other/b.ts"]);
        let text = r#"{
            // a comment
            "include": ["src"],
            "compilerOptions": { "customConditions": ["near"], },
        }"#;
        folder.write("tsconfig.json", text);
        assert_eq!(folder.conditions("other/b.ts"), ["near"]);
    }

    #[test]
    fn a_folder_for_the_output_alone_does_not_say_where_the_source_is() {
        let folder = Folder::new(&[]);
        let sources = |options: Value| {
            folder.write("tsconfig.json", &json!({ "compilerOptions": options }).to_string());
            nearest().sources_of(&folder.root, &folder.root.join("dist/a"))
        };
        assert_eq!(sources(json!({ "outDir": "dist" })), Vec::<PathBuf>::new());
        let with_root = json!({ "outDir": "dist", "rootDir": "src" });
        assert_eq!(sources(with_root), [folder.root.join("src/a")]);
    }

    #[test]
    fn a_star_alone_is_no_alias() {
        let folder = Folder::new(&["a.ts"]);
        let options = json!({ "paths": { "*": ["./src/*"], "@/*": ["./src/*"] } });
        folder.write("tsconfig.json", &json!({ "compilerOptions": options }).to_string());
        let file = folder.root.join("a.ts");
        assert!(!nearest().is_alias(&file, "anything"));
        assert!(nearest().is_alias(&file, "@/anything"));
    }
}
