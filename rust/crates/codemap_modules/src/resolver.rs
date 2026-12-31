//! Which file an import leads to.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;

use oxc_resolver::{
    ResolveError, ResolveOptions, TsconfigDiscovery, TsconfigOptions, TsconfigReferences,
};
use rusqlite::Connection;

use crate::deno::Mapped;
use crate::disk_spelling::DiskSpelling;
use crate::door::Resolver as Oxc;
use crate::framework_names;
use crate::json::is_truthy;
use crate::language::{LanguageModules, Target};
use crate::manifest::Manifest;
use crate::memo::Memo;
use crate::moved::{Moved, follow};
use crate::own_packages::OwnPackages;
use crate::own_source::OwnSources;
use crate::paths::{extension, folder_of, inside, join, resolve, text};
use crate::specifier::{
    Importer, is_css_file, is_in_node_modules, is_package, is_relative, package_name, without_query,
};
use crate::suffixes::{REACT_NATIVE, Suffixes};
use crate::tsconfig::{Conditions, Tsconfig, Tsconfigs};

/// Packages can offer another file to each.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ImportKind {
    Import,
    /// `import type`, which reads only types.
    Type,
    Require,
}

/// Remembers what it read from the disk, so each run needs a new one.
pub(crate) struct Resolver {
    root: PathBuf,
    setting: Tsconfig,
    moved: Rc<[Moved]>,
    tsconfigs: Rc<Tsconfigs>,
    packages: OwnPackages,
    sources: OwnSources,
    spelling: Option<DiskSpelling>,
    engines: Memo<Options, Rc<Engine>>,
    /// Of a folder, if they are the same for all of its files.
    suffixes: Memo<String, Option<Suffixes>>,
    /// What those without a tsconfig know of the disk.
    without_tsconfig: Oxc,
    /// Beside JavaScript.
    pub(crate) languages: Vec<Arc<dyn LanguageModules>>,
}

/// oxc-resolver, which keeps its answers for one set of options.
struct Engine {
    oxc: Oxc,
    /// The tsconfigs that it can't load, and whether the message names one. It
    /// remembers only those that it can, and would read these for each import.
    broken_tsconfigs: Memo<PathBuf, Option<bool>>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct Options {
    importer: Importer,
    kind: ImportKind,
    has_tsconfig: bool,
    endings: Endings,
    /// `helper.d.ts` before `helper.js`.
    prefers_declarations: bool,
    suffixes: Suffixes,
    conditions: Conditions,
}

/// Which files an import without an ending can mean.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
enum Endings {
    Code,
    /// Node and bundlers try `.json` last.
    CodeAndJson,
    Declarations,
}

pub(crate) const CODE: [&str; 8] = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/// For `import type`, in the order of TypeScript.
const TYPES: [&str; 11] =
    [".ts", ".tsx", ".mts", ".cts", ".d.ts", ".d.mts", ".d.cts", ".js", ".jsx", ".mjs", ".cjs"];

/// Who asks, and in which way.
#[derive(Clone)]
struct Query<'a> {
    file: &'a Path,
    importer: Importer,
    kind: ImportKind,
    conditions: Conditions,
    suffixes: Suffixes,
    only_declarations: bool,
    prefers_declarations: bool,
}

enum Answer {
    Path(String),
    Nothing {
        /// The message has the word in it. That can also be the import itself.
        names_tsconfig: bool,
    },
}

impl Answer {
    fn path(self) -> Option<String> {
        match self {
            Self::Path(path) => Some(path),
            Self::Nothing { .. } => None,
        }
    }
}

impl Resolver {
    /// `root` is the real path of the project.
    pub(crate) fn new(root: &Path, setting: Tsconfig, moved: &[Moved]) -> Self {
        let moved = Rc::from(moved);
        let tsconfigs = Rc::new(Tsconfigs::new(setting.clone(), Rc::clone(&moved)));
        Self {
            root: root.to_owned(),
            setting,
            moved,
            packages: OwnPackages::new(root),
            sources: OwnSources::new(root, Rc::clone(&tsconfigs)),
            tsconfigs,
            spelling: DiskSpelling::of(root),
            engines: Memo::default(),
            suffixes: Memo::default(),
            without_tsconfig: Oxc::default(),
            languages: Vec::new(),
        }
    }

    pub(crate) fn root(&self) -> &Path {
        &self.root
    }

    pub(crate) fn tsconfigs(&self) -> &Tsconfigs {
        &self.tsconfigs
    }

    pub(crate) fn packages(&self) -> &OwnPackages {
        &self.packages
    }

    pub(crate) fn sources(&self) -> &OwnSources {
        &self.sources
    }

    pub(crate) fn keeps_type_imports(&self, file: &str) -> bool {
        self.tsconfigs.keeps_type_imports(&self.root.join(file))
    }

    /// By `paths` of a tsconfig, or as a package of the project.
    pub(crate) fn is_own(&self, file: &str, specifier: &str) -> bool {
        self.tsconfigs.is_alias(&self.root.join(file), specifier)
            || self.packages.package_of_import(file, specifier).is_some()
            || match self.packages.mapped(file, specifier) {
                Some(Mapped::Place(_)) => true,
                Some(Mapped::Package(name)) => {
                    self.packages.package_of_import(file, &name).is_some()
                }
                Some(Mapped::Elsewhere) | None => false,
            }
    }

    /// Whether a `node_modules` above the file has `name`.
    pub(crate) fn is_installed(&self, file: &str, name: &str) -> bool {
        let folders = self.root.join(file);
        folders
            .ancestors()
            .skip(1)
            .any(|folder| codemap_disk::exists(&folder.join("node_modules").join(name)))
    }

    /// Nothing for JavaScript, and for a language that nobody asked for.
    pub(crate) fn language_of(&self, file: &str) -> Option<&dyn LanguageModules> {
        let mut languages = self.languages.iter().map(|language| &**language);
        languages.find(|modules| (modules.language().has)(file))
    }

    /// Nothing for JavaScript.
    pub(crate) fn target_in_language(&self, file: &str, module: &str) -> Option<Target> {
        Some(self.language_of(file)?.find(file, module))
    }

    /// Whether the imports of a file aren't resolved here, but where it was read.
    pub(crate) fn is_resolved_already(&self, file: &str) -> bool {
        self.language_of(file).is_some_and(|modules| modules.language().resolves_while_reading)
    }

    /// See [`Language::has_edges_from_names`](crate::Language).
    pub(crate) fn has_edges_from_names(&self, file: &str) -> bool {
        self.language_of(file).is_some_and(|modules| modules.language().has_edges_from_names)
    }

    /// Before the first import is resolved. Gives what the sources of each language
    /// say about modules, see [`LanguageModules::learn`].
    pub(crate) fn learn(&self, db: &Connection) -> rusqlite::Result<BTreeMap<&str, String>> {
        let mut said = BTreeMap::new();
        for modules in &self.languages {
            let text = modules.learn(db)?;
            if !text.is_empty() {
                said.insert(modules.language().name, text);
            }
        }
        Ok(said)
    }

    /// See [`LanguageModules::write_edges`].
    pub(crate) fn write_edges_of_languages(
        &self,
        db: &Connection,
        files: Option<&[String]>,
    ) -> rusqlite::Result<()> {
        self.languages.iter().try_for_each(|modules| modules.write_edges(db, files))
    }

    /// Both paths are relative to the project.
    pub(crate) fn resolve(&self, file: &str, specifier: &str, kind: ImportKind) -> Option<String> {
        if let Some(target) = self.target_in_language(file, specifier) {
            return target.into_file();
        }
        let source = without_query(specifier);
        let path = self.root.join(file);
        let query = Query {
            file: &path,
            importer: Importer::of(file),
            kind,
            conditions: Conditions::default(),
            suffixes: self.suffixes_for(file),
            only_declarations: false,
            // Those of a package from npm lead out of the project.
            prefers_declarations: kind == ImportKind::Type
                && (!is_package(source) || self.is_own(file, source)),
        };
        if query.importer == Importer::Stylesheet {
            return if is_css_file(source) { self.find_in_project(&query, source) } else { None };
        }
        if let Some(found) = self.find_mapped(&query, file, source) {
            return Some(found);
        }
        let own_package =
            if is_package(source) { self.packages.package_of_import(file, source) } else { None };
        let conditions = if is_relative(source) {
            Conditions::default()
        } else {
            self.tsconfigs.conditions_for(&path)
        };
        let query_with_conditions = Query { conditions, ..query.clone() };
        let found = if query_with_conditions.conditions.is_empty() {
            None
        } else {
            self.find_in_project(&query_with_conditions, source)
        };
        let found = found.or_else(|| self.find_in_project(&query, source));
        let found = match own_package {
            Some(package) => self.find_own(&query_with_conditions, source, &package, found),
            None if source.starts_with('#') => {
                self.find_private(&query_with_conditions, file, source, found)
            }
            None => found,
        };
        found
            .or_else(|| {
                let places = framework_names::places_of(&self.packages, file, source);
                places.iter().find_map(|place| {
                    self.find(&query, &text(&self.root.join(place)), false).path()
                })
            })
            .or_else(|| {
                let query = Query { only_declarations: true, ..query_with_conditions };
                self.find_in_project(&query, source)
            })
    }

    fn find_mapped(&self, query: &Query, file: &str, source: &str) -> Option<String> {
        match self.packages.mapped(file, source)? {
            Mapped::Place(path) => self.find(query, &text(&self.root.join(path)), false).path(),
            Mapped::Package(name) => {
                let package = self.packages.package_of_import(file, &name)?;
                self.find_own(query, &name, &package, None)
            }
            Mapped::Elsewhere => None,
        }
    }

    fn find_in_project(&self, query: &Query, source: &str) -> Option<String> {
        let has_tsconfig = !matches!(self.setting, Tsconfig::None);
        let names_tsconfig = match self.find(query, source, has_tsconfig) {
            Answer::Path(path) => return Some(path),
            Answer::Nothing { names_tsconfig } => names_tsconfig,
        };
        if query.importer == Importer::Stylesheet || !matches!(self.setting, Tsconfig::Nearest) {
            return None;
        }
        self.find_by_mapping(query, source)
            .or_else(|| if names_tsconfig { self.find(query, source, false).path() } else { None })
    }

    /// oxc-resolver applies no `paths` to a file that no tsconfig includes, such
    /// as a test or a script, and resolves nothing at all below a tsconfig that
    /// extends or references a missing file.
    fn find_by_mapping(&self, query: &Query, source: &str) -> Option<String> {
        self.tsconfigs.mappings_for(query.file).into_iter().find_map(|mapping| {
            let targets = mapping.targets(source);
            targets.iter().find_map(|target| self.find(query, target, false).path())
        })
    }

    /// The source goes before what a build made of it.
    fn find_own(
        &self,
        query: &Query,
        source: &str,
        package: &Manifest,
        found: Option<String>,
    ) -> Option<String> {
        let subpath = format!(".{}", &source[package_name(source).len()..]);
        if package.has_exports_of_deno {
            let exported = self.sources.exported_by_deno(package, &subpath);
            return exported.map(|path| self.spell(path)).or(found);
        }
        // Somebody wrote it because a build doesn't make it, so the source may lack
        // these types.
        if query.kind == ImportKind::Type
            && let Some(types) = self.sources.hand_written_types(package, &subpath)
        {
            return Some(self.spell(types));
        }
        if let Some(found) = &found
            && !self.sources.is_built(package, found)
        {
            return Some(found.clone());
        }
        let folder = resolve(&self.root, &package.folder);
        let has_exports = package.fields.get("exports").is_some_and(is_truthy);
        let search = |query: Query| {
            if has_exports {
                let file = format!("index{}", extension(&text(query.file)));
                let query = Query { file: &folder.join(file), ..query };
                self.find(&query, source, false).path()
            } else {
                self.find(&query, &join(&text(&folder), &subpath), false).path()
            }
        };
        let without_conditions = Query { conditions: Conditions::default(), ..query.clone() };
        let linked = found
            .or_else(|| if query.conditions.is_empty() { None } else { search(query.clone()) })
            .or_else(|| search(without_conditions));
        if let Some(linked) = &linked
            && !self.sources.is_built(package, linked)
        {
            return Some(linked.clone());
        }
        if let Some(path) = self
            .source_behind(query, package, &subpath)
            // With a build, the conditions say which file it is.
            .or_else(|| match linked {
                Some(_) => None,
                None => self.sources.named_source_of(package, &subpath),
            })
        {
            return Some(self.spell(path));
        }
        let types = std::iter::once("types".to_owned()).chain(query.conditions.iter().cloned());
        search(Query { conditions: types.collect(), only_declarations: true, ..query.clone() })
            .or(linked)
    }

    /// The `imports` of a package can lead into its build, too: `#lib/task` to
    /// `./dist/task.mjs`.
    fn find_private(
        &self,
        query: &Query,
        file: &str,
        source: &str,
        found: Option<String>,
    ) -> Option<String> {
        let Some(package) = self.packages.own_package_json(folder_of(file)) else {
            return found;
        };
        if found.as_ref().is_some_and(|found| !self.sources.is_built(&package, found)) {
            return found;
        }
        let behind = self.source_behind(query, &package, source);
        behind.map(|path| self.spell(path)).or(found)
    }

    fn source_behind(&self, query: &Query, package: &Manifest, subpath: &str) -> Option<String> {
        let kind = query.kind.condition();
        let with: Vec<&str> =
            ["node", kind].into_iter().chain(query.conditions.iter().map(String::as_str)).collect();
        let source_of = |conditions: &[&str]| self.sources.source_of(package, subpath, conditions);
        source_of(&with).or_else(|| source_of(&["node", kind]))
    }

    fn find(&self, query: &Query, source: &str, has_tsconfig: bool) -> Answer {
        let suffixes = &query.suffixes;
        let find = |endings, suffixes: &Suffixes| {
            self.find_with(query, source, has_tsconfig, endings, suffixes)
        };
        if query.only_declarations {
            return find(Endings::Declarations, suffixes);
        }
        // The plain file stands for those of the platforms, also in a folder.
        let has_platforms = *suffixes == Suffixes::Platforms;
        let plain = if has_platforms { &Suffixes::None } else { suffixes };
        let answer = find(Endings::CodeAndJson, plain);
        // Hardly any import leads to one without its ending.
        let is_implied = matches!(&answer, Answer::Path(path)
            if extension(path) == ".json" && extension(source) != ".json");
        // Only `require` of Node takes `Data.json` before `Data/index.js`.
        let is_by_node =
            query.importer == Importer::JavaScript && query.kind == ImportKind::Require;
        if is_implied
            && !is_by_node
            && let code @ Answer::Path(_) = find(Endings::Code, plain)
        {
            return code;
        }
        if has_platforms
            && (is_implied || matches!(answer, Answer::Nothing { .. }))
            && let code @ Answer::Path(_) = find(Endings::Code, suffixes)
        {
            return code;
        }
        answer
    }

    fn suffixes_for(&self, file: &str) -> Suffixes {
        // Of nearly all folders, that is the whole answer.
        let shared = self.suffixes.get(folder_of(file), || {
            if self.has_platforms(file) {
                Some(Suffixes::Platforms)
            } else if self.tsconfigs.has_suffixes(&self.root.join(folder_of(file))) {
                None
            } else {
                Some(Suffixes::None)
            }
        });
        shared.unwrap_or_else(|| {
            let of_tsconfig = self.tsconfigs.suffixes_for(&self.root.join(file));
            of_tsconfig.map_or(Suffixes::None, Suffixes::Tsconfig)
        })
    }

    /// Whether the package of the file uses React Native, which has files for one
    /// platform.
    pub(crate) fn has_platforms(&self, file: &str) -> bool {
        self.packages.uses_one_of(folder_of(file), &REACT_NATIVE)
    }

    /// Whether another file can go before the one with the plain name.
    pub(crate) fn has_module_suffixes(&self, file: &str) -> bool {
        matches!(self.suffixes_for(file), Suffixes::Tsconfig(_))
    }

    fn find_with(
        &self,
        query: &Query,
        source: &str,
        has_tsconfig: bool,
        endings: Endings,
        suffixes: &Suffixes,
    ) -> Answer {
        let options = Options {
            importer: query.importer,
            kind: query.kind,
            has_tsconfig,
            endings,
            prefers_declarations: query.prefers_declarations,
            suffixes: suffixes.clone(),
            conditions: Rc::clone(&query.conditions),
        };
        let engine = self.engines.get(&options, || {
            let tsconfig = has_tsconfig.then_some(&self.setting);
            let options = options.for_oxc(tsconfig);
            // What they remember of a tsconfig depends on the order, so these share nothing.
            let oxc = if has_tsconfig {
                Oxc::new(options)
            } else {
                self.without_tsconfig.clone_with_options(options)
            };
            Rc::new(Engine { oxc, broken_tsconfigs: Memo::default() })
        });
        if has_tsconfig && let Some(names_tsconfig) = self.fails_to_load(&engine, query) {
            return Answer::Nothing { names_tsconfig };
        }
        match engine.oxc.resolve_file(query.file, source) {
            // Not one of the `imports` of the package. With a `baseUrl` it counts as
            // a place in the file that the package itself leads to: `b.js#inner`.
            Ok(found)
                if (source.starts_with('#') || source.contains("/#"))
                    && !codemap_disk::is_file(&found.full_path()) =>
            {
                Answer::Nothing { names_tsconfig: false }
            }
            Ok(found) => {
                match inside(&self.root, &follow(resolve(&found.full_path(), ""), &self.moved)) {
                    Some(path) => Answer::Path(self.spell(path)),
                    None => Answer::Nothing { names_tsconfig: false },
                }
            }
            Err(error) => Answer::Nothing { names_tsconfig: names_tsconfig(&error) },
        }
    }

    /// For the nearest tsconfig of a file: `None` if it can be loaded.
    fn fails_to_load(&self, engine: &Engine, query: &Query) -> Option<bool> {
        let is_read_by_oxc = matches!(self.setting, Tsconfig::Nearest)
            && query.importer != Importer::Stylesheet
            && !query.file.iter().any(|part| part == "node_modules")
            // oxc-resolver cuts a path there.
            && !query.file.as_os_str().as_encoded_bytes().iter().any(|byte| b"?#".contains(byte));
        if !is_read_by_oxc {
            return None;
        }
        let path = self.tsconfigs.nearest_to(query.file.parent()?)?;
        engine.broken_tsconfigs.get(path.as_path(), || match engine.oxc.resolve_tsconfig(&path) {
            Ok(_) => None,
            // It looks for the next one above.
            Err(ResolveError::TsconfigLoadFailed { source, .. })
                if matches!(*source, ResolveError::IOError(_)) =>
            {
                None
            }
            Err(error) => Some(names_tsconfig(&error)),
        })
    }

    fn spell(&self, path: String) -> String {
        match &self.spelling {
            Some(spelling) if !is_in_node_modules(&path) => spelling.spell(&path),
            _ => path,
        }
    }
}

fn names_tsconfig(error: &ResolveError) -> bool {
    error.to_string().to_ascii_lowercase().contains("tsconfig")
}

impl ImportKind {
    /// As the index calls it. Every other word is an import.
    pub(crate) fn of(kind: &str) -> Self {
        match kind {
            "require" => Self::Require,
            "type" => Self::Type,
            _ => Self::Import,
        }
    }

    fn condition(self) -> &'static str {
        match self {
            Self::Import | Self::Type => "import",
            Self::Require => "require",
        }
    }
}

impl Options {
    fn aliases(&self, aliases: &[(&str, &[&str])]) -> Vec<(String, Vec<String>)> {
        aliases.iter().map(|(from, to)| ((*from).to_owned(), self.suffixes.with(to))).collect()
    }

    fn for_oxc(&self, tsconfig: Option<&Tsconfig>) -> ResolveOptions {
        if self.importer == Importer::Stylesheet {
            return ResolveOptions {
                extensions: Vec::new(),
                main_files: Vec::new(),
                main_fields: Vec::new(),
                exports_fields: Vec::new(),
                imports_fields: Vec::new(),
                modules: Vec::new(),
                prefer_relative: true,
                ..ResolveOptions::default()
            };
        }
        let conditions = ["node", self.kind.condition()].into_iter().map(str::to_owned);
        let options = ResolveOptions {
            tsconfig: tsconfig.and_then(discovery),
            condition_names: conditions.chain(self.conditions.iter().cloned()).collect(),
            ..ResolveOptions::default()
        };
        // A file that runs stays the target. A declaration answers only where
        // nothing else does, and never for a package from npm.
        if self.endings == Endings::Declarations {
            return ResolveOptions {
                extensions: self.suffixes.with(&[".d.ts", ".d.mts", ".d.cts"]),
                extension_alias: self.aliases(&[
                    (".js", &[".d.ts"]),
                    (".jsx", &[".d.ts"]),
                    (".mjs", &[".d.mts"]),
                    (".cjs", &[".d.cts"]),
                ]),
                main_fields: owned(&["types", "typings"]),
                modules: Vec::new(),
                ..options
            };
        }
        let code: &[&str] = if self.prefers_declarations { &TYPES } else { &CODE };
        ResolveOptions {
            extensions: match self.endings {
                Endings::CodeAndJson => [self.suffixes.with(code), owned(&[".json"])].concat(),
                _ => self.suffixes.with(code),
            },
            extension_alias: self.aliases(match self.importer {
                _ if self.prefers_declarations => &[
                    (".js", &[".ts", ".tsx", ".d.ts", ".js", ".jsx"]),
                    (".jsx", &[".tsx", ".ts", ".d.ts", ".jsx", ".js"]),
                    (".mjs", &[".mts", ".d.mts", ".mjs"]),
                    (".cjs", &[".cts", ".d.cts", ".cjs"]),
                ],
                Importer::JavaScript => &[
                    (".js", &[".js", ".ts", ".tsx", ".jsx"]),
                    (".jsx", &[".jsx", ".tsx", ".ts", ".js"]),
                    (".mjs", &[".mjs", ".mts"]),
                    (".cjs", &[".cjs", ".cts"]),
                ],
                _ => &[
                    (".js", &[".ts", ".tsx", ".js", ".jsx"]),
                    (".jsx", &[".tsx", ".ts", ".jsx", ".js"]),
                    (".mjs", &[".mts", ".mjs"]),
                    (".cjs", &[".cts", ".cjs"]),
                ],
            }),
            main_fields: match self.kind {
                ImportKind::Import | ImportKind::Type => owned(&["module", "main"]),
                ImportKind::Require => owned(&["main"]),
            },
            ..options
        }
    }
}

fn discovery(setting: &Tsconfig) -> Option<TsconfigDiscovery> {
    match setting {
        Tsconfig::None => None,
        Tsconfig::Nearest => Some(TsconfigDiscovery::Auto),
        Tsconfig::File(path) => Some(TsconfigDiscovery::Manual(TsconfigOptions {
            config_file: path.clone(),
            references: TsconfigReferences::Disabled,
        })),
    }
}

fn owned(texts: &[&str]) -> Vec<String> {
    texts.iter().map(|text| (*text).to_owned()).collect()
}
