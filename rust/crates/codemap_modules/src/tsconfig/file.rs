use std::path::Path;
use std::rc::Rc;

use serde_json::Value;

use super::Conditions;
use crate::json::{self, Object, text_list};

/// A pattern and where it leads.
pub(super) type PathMap = Vec<(String, Vec<String>)>;

pub(super) struct TsconfigFile {
    pub(super) extends: Vec<String>,
    pub(super) references: Vec<String>,
    pub(super) base_url: Option<String>,
    pub(super) paths: Option<Rc<PathMap>>,
    pub(super) conditions: Option<Conditions>,
    pub(super) lists: FileLists,
    pub(super) options: Options,
}

#[derive(Default)]
pub(super) struct FileLists {
    pub(super) files: Option<Vec<String>>,
    pub(super) include: Option<Vec<String>>,
    pub(super) exclude: Option<Vec<String>>,
}

/// `null` counts: it removes what an extended config says.
#[derive(Clone, Default)]
pub(super) struct Options {
    pub(super) allow_js: Option<Value>,
    pub(super) check_js: Option<Value>,
    pub(super) composite: Option<Value>,
    pub(super) root_dir: Option<Value>,
    pub(super) out_dir: Option<Value>,
    pub(super) declaration_dir: Option<Value>,
    verbatim_module_syntax: Option<Value>,
    imports_not_used_as_values: Option<Value>,
    pub(super) module_suffixes: Option<Value>,
    pub(super) jsx: Option<Value>,
    pub(super) jsx_factory: Option<Value>,
    pub(super) jsx_fragment_factory: Option<Value>,
    pub(super) jsx_import_source: Option<Value>,
    pub(super) react_namespace: Option<Value>,
    pub(super) no_unused_locals: Option<Value>,
}

impl TsconfigFile {
    pub(super) fn read(path: &Path) -> Option<Self> {
        let bytes = codemap_disk::read(path).ok()?;
        let text = json::without_comments_and_trailing_commas(&String::from_utf8_lossy(&bytes));
        let config = json::parse_object(&text)?;
        let none = Object::new();
        let options = config.get("compilerOptions").and_then(Value::as_object).unwrap_or(&none);
        let list = |name: &str| config.get(name).and_then(text_list).map(with_slashes);
        Some(Self {
            extends: match config.get("extends") {
                Some(Value::String(base)) => vec![base.clone()],
                Some(bases) => text_list(bases).unwrap_or_default(),
                None => Vec::new(),
            },
            references: with_slashes(references(&config)),
            base_url: options.get("baseUrl").and_then(Value::as_str).map(str::to_owned),
            paths: options.get("paths").map(|paths| Rc::new(path_map(paths))),
            conditions: match options.get("customConditions") {
                Some(Value::Null) => Some(Conditions::default()),
                conditions => conditions.and_then(text_list).map(Into::into),
            },
            lists: FileLists {
                files: list("files"),
                include: list("include")
                    .map(|list| keep(list, |text| is_valid(text) && !ends_with_any_folders(text))),
                exclude: list("exclude").map(|list| keep(list, is_valid)),
            },
            options: Options::of(options),
        })
    }
}

fn references(config: &Object) -> Vec<String> {
    let references = config.get("references").and_then(Value::as_array);
    let paths = references.into_iter().flatten().filter_map(|entry| entry.get("path")?.as_str());
    paths.map(str::to_owned).collect()
}

fn path_map(paths: &Value) -> PathMap {
    let paths = paths.as_object().into_iter().flatten();
    paths
        .map(|(pattern, targets)| (pattern.clone(), text_list(targets).unwrap_or_default()))
        .collect()
}

fn with_slashes(paths: Vec<String>) -> Vec<String> {
    paths.into_iter().map(|path| path.replace('\\', "/")).collect()
}

fn keep(mut patterns: Vec<String>, is_kept: impl Fn(&str) -> bool) -> Vec<String> {
    patterns.retain(|pattern| is_kept(pattern));
    patterns
}

/// TypeScript skips an empty pattern and one with `..` after `**`.
fn is_valid(pattern: &str) -> bool {
    let mut after = pattern.split('/').skip_while(|part| *part != "**");
    !pattern.is_empty() && !after.any(|part| part == "..")
}

fn ends_with_any_folders(pattern: &str) -> bool {
    let pattern = pattern.strip_suffix('/').unwrap_or(pattern);
    pattern == "**" || pattern.ends_with("/**")
}

impl FileLists {
    pub(super) fn map(&self, place: impl Fn(&str) -> String) -> Self {
        let places = |list: &Option<Vec<String>>| {
            Some(list.as_ref()?.iter().map(|path| place(path)).collect())
        };
        Self {
            files: places(&self.files),
            include: places(&self.include),
            exclude: places(&self.exclude),
        }
    }

    pub(super) fn or(self, base: Self) -> Self {
        Self {
            files: self.files.or(base.files),
            include: self.include.or(base.include),
            exclude: self.exclude.or(base.exclude),
        }
    }
}

impl Options {
    fn of(options: &Object) -> Self {
        let option = |name| options.get(name).cloned();
        Self {
            allow_js: option("allowJs"),
            check_js: option("checkJs"),
            composite: option("composite"),
            root_dir: option("rootDir"),
            out_dir: option("outDir"),
            declaration_dir: option("declarationDir"),
            verbatim_module_syntax: option("verbatimModuleSyntax"),
            imports_not_used_as_values: option("importsNotUsedAsValues"),
            module_suffixes: option("moduleSuffixes"),
            jsx: option("jsx"),
            jsx_factory: option("jsxFactory"),
            jsx_fragment_factory: option("jsxFragmentFactory"),
            jsx_import_source: option("jsxImportSource"),
            react_namespace: option("reactNamespace"),
            no_unused_locals: option("noUnusedLocals"),
        }
    }

    pub(super) fn with_places(&self, place: impl Fn(&str) -> String) -> Self {
        let place = |option: &Option<Value>| match option {
            Some(Value::String(path)) => Some(Value::String(place(path))),
            other => other.clone(),
        };
        Self {
            root_dir: place(&self.root_dir),
            out_dir: place(&self.out_dir),
            declaration_dir: place(&self.declaration_dir),
            ..self.clone()
        }
    }

    pub(super) fn or(self, base: Self) -> Self {
        Self {
            allow_js: self.allow_js.or(base.allow_js),
            check_js: self.check_js.or(base.check_js),
            composite: self.composite.or(base.composite),
            root_dir: self.root_dir.or(base.root_dir),
            out_dir: self.out_dir.or(base.out_dir),
            declaration_dir: self.declaration_dir.or(base.declaration_dir),
            verbatim_module_syntax: self.verbatim_module_syntax.or(base.verbatim_module_syntax),
            imports_not_used_as_values: self
                .imports_not_used_as_values
                .or(base.imports_not_used_as_values),
            module_suffixes: self.module_suffixes.or(base.module_suffixes),
            jsx: self.jsx.or(base.jsx),
            jsx_factory: self.jsx_factory.or(base.jsx_factory),
            jsx_fragment_factory: self.jsx_fragment_factory.or(base.jsx_fragment_factory),
            jsx_import_source: self.jsx_import_source.or(base.jsx_import_source),
            react_namespace: self.react_namespace.or(base.react_namespace),
            no_unused_locals: self.no_unused_locals.or(base.no_unused_locals),
        }
    }

    pub(super) fn reads_javascript(&self) -> bool {
        let allow_js = self.allow_js.as_ref().filter(|value| !value.is_null());
        allow_js.or(self.check_js.as_ref()) == Some(&Value::Bool(true))
    }

    pub(super) fn speak_of_type_imports(&self) -> bool {
        self.verbatim_module_syntax.is_some() || self.imports_not_used_as_values.is_some()
    }

    pub(super) fn keep_type_imports(&self) -> bool {
        let unused = self.imports_not_used_as_values.as_ref().and_then(Value::as_str);
        self.verbatim_module_syntax == Some(Value::Bool(true))
            || unused.is_some_and(|unused| {
                unused.eq_ignore_ascii_case("preserve") || unused.eq_ignore_ascii_case("error")
            })
    }
}
