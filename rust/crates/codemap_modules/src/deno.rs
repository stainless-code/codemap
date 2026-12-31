//! What a `deno.json` says, in the words of a `package.json`.
//! <https://docs.deno.com/runtime/fundamentals/workspaces/>,
//! <https://docs.deno.com/runtime/reference/deno_json/#dependencies>

use std::path::Path;

use codemap_text::{DENO_CONFIGS, js};
use serde_json::Value;

use crate::disk_state::{hash, hash_of_file};
use crate::json::{self, Object};
use crate::manifest::is_outside;
use crate::paths::{folder_of, is_in_folder, join};
use crate::specifier::{is_relative, package_name};

/// What decides where imports lead. A new field has to be added here.
const FIELDS: [&str; 8] =
    ["name", "version", "exports", "workspace", "links", "imports", "scopes", "importMap"];

/// The one that Deno would read in this folder, with its path.
fn read(root: &Path, folder: &str) -> Option<(String, Object)> {
    let paths = DENO_CONFIGS.map(|name| join(folder, name));
    let path = paths.into_iter().find(|path| codemap_disk::is_file(&root.join(path)))?;
    let config = read_file(root, &path)?;
    Some((path, config))
}

fn read_file(root: &Path, path: &str) -> Option<Object> {
    let bytes = codemap_disk::read(&root.join(path)).ok()?;
    parse(&String::from_utf8_lossy(&bytes))
}

fn parse(text: &str) -> Option<Object> {
    json::parse_object(&json::without_comments_and_trailing_commas(text))
}

/// The one that `importMap` names.
fn read_map(root: &Path, folder: &str, config: &Object) -> Option<Object> {
    read_file(root, &path_of_map(folder, config)?)
}

/// The fields of a `package.json` that say the same. `map` stands for the
/// `imports` of the config.
fn as_manifest(config: &Object, map: Option<&Object>) -> Object {
    let mut fields = Object::new();
    for name in ["name", "version", "exports"] {
        if let Some(value) = config.get(name) {
            fields.insert(name.to_owned(), value.clone());
        }
    }
    if config.get("publish") == Some(&Value::Bool(false)) {
        fields.insert("private".to_owned(), Value::Bool(true));
    }
    let imports = map.unwrap_or(config).get("imports").and_then(Value::as_object);
    let mut dependencies = Object::new();
    for (name, target) in imports.into_iter().flatten() {
        let Some(target) = target.as_str() else { continue };
        let Some(package) = Registry::of(target) else { continue };
        let without_subpath = &target[..target.len() - package.subpath.len()];
        let name = package_name(name.trim_end_matches('/')).to_owned();
        dependencies.entry(name).or_insert_with(|| Value::from(without_subpath));
    }
    if !dependencies.is_empty() {
        fields.insert("dependencies".to_owned(), Value::Object(dependencies));
    }
    fields
}

/// With everything else in it, such as `tasks`, where a package can be named.
pub(crate) fn fields_of(root: &Path, path: &str) -> Option<Object> {
    let config = read_file(root, path)?;
    let mut fields = as_manifest(&config, read_map(root, folder_of(path), &config).as_ref());
    let others = config.into_iter().filter(|(name, _)| !FIELDS.contains(&&**name));
    for (name, value) in others {
        fields.entry(name).or_insert(value);
    }
    Some(fields)
}

/// What decides about the code, with the packages as `dependencies` and only the
/// other targets as `imports`. For comparing two versions of a `deno.json`.
pub fn compared_fields(text: &str) -> Option<Object> {
    let mut config = parse(text)?;
    for without_effect in ["fmt", "lint", "publish"] {
        config.shift_remove(without_effect);
    }
    if let Some(Value::Object(dependencies)) =
        as_manifest(&config, None).shift_remove("dependencies")
    {
        config.insert("dependencies".to_owned(), Value::Object(dependencies));
    }
    if let Some(Value::Object(imports)) = config.get_mut("imports") {
        imports.retain(|_, target| target.as_str().and_then(Registry::of).is_none());
        if imports.is_empty() {
            config.shift_remove("imports");
        }
    }
    Some(config)
}

/// What a `package.json` beside it says goes first.
pub(crate) fn add_to_manifest(root: &Path, folder: &str, fields: Option<Object>) -> Option<Object> {
    let Some((_, config)) = read(root, folder).filter(|(path, _)| !is_outside(root, path)) else {
        return fields;
    };
    let mut fields = fields.unwrap_or_default();
    let map = read_map(root, folder, &config);
    for (name, value) in as_manifest(&config, map.as_ref()) {
        match (fields.get_mut(&name), value) {
            (Some(Value::Object(known)), Value::Object(more)) if name == "dependencies" => {
                for (package, range) in more {
                    known.entry(package).or_insert(range);
                }
            }
            (Some(_), _) => {}
            (None, value) => {
                fields.insert(name, value);
            }
        }
    }
    Some(fields)
}

/// `["./add", "packages/*", "!packages/old"]`, with the packages that `links` puts
/// before those of a registry.
pub(crate) fn workspace_patterns(root: &Path) -> Vec<String> {
    let Some((_, config)) = read(root, ".") else { return Vec::new() };
    let members = match config.get("workspace") {
        Some(Value::Object(workspace)) => workspace.get("members"),
        other => other,
    };
    let lists = [members, config.get("links")].into_iter().flatten();
    lists.filter_map(json::text_list).flatten().filter(|pattern| !pattern.contains(':')).collect()
}

/// The config and the file that `importMap` names, each with a hash of what
/// counts in it. Its tasks and settings for the linter don't.
pub(crate) fn inputs_of(root: &Path, config: &str) -> Vec<(String, Option<String>)> {
    let path = root.join(config);
    let Ok(bytes) = codemap_disk::read(&path) else { return Vec::new() };
    let text = String::from_utf8_lossy(&bytes);
    let Some(fields) = parse(&text) else {
        // Nobody can say which part counts.
        return vec![(config.to_owned(), Some(hash(&text)))];
    };
    let counted = FIELDS.iter().map(|name| fields.get(*name).cloned().unwrap_or_default());
    let counted = js::stringify(&counted.collect::<Value>());
    let mut inputs = vec![(config.to_owned(), Some(hash(&counted)))];
    if let Some(map) = path_of_map(folder_of(config), &fields) {
        let hash = hash_of_file(&root.join(&map));
        inputs.push((map, hash));
    }
    inputs
}

fn path_of_map(folder: &str, config: &Object) -> Option<String> {
    let path = config.get("importMap")?.as_str()?;
    (!path.contains(':')).then(|| join(folder, path))
}

/// `jsr:@std/assert@^1.0.0/equals`, also with a `/` behind the colon.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Registry<'a> {
    name: &'a str,
    /// `/equals`
    subpath: &'a str,
}

impl<'a> Registry<'a> {
    fn of(specifier: &'a str) -> Option<Self> {
        let rest = specifier.strip_prefix("jsr:").or_else(|| specifier.strip_prefix("npm:"))?;
        let rest = rest.strip_prefix('/').unwrap_or(rest);
        let with_range = package_name(rest);
        let subpath = &rest[with_range.len()..];
        // The first `@` belongs to the scope.
        let range = with_range.char_indices().skip(1).find(|(_, c)| *c == '@');
        let name = range.map_or(with_range, |(at, _)| &with_range[..at]);
        (!name.is_empty()).then_some(Self { name, subpath })
    }

    /// As somebody would import it from the workspace.
    fn specifier(&self) -> String {
        format!("{}{}", self.name, self.subpath)
    }
}

/// Where the `imports` of a config lead.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Mapped {
    /// From the top of the project. It can be missing.
    Place(String),
    /// A package that can also be one of the workspace.
    Package(String),
    /// `https://…`, `node:fs`
    Elsewhere,
}

type Entries = Vec<(String, String)>;

#[derive(Debug, Default)]
pub(crate) struct ImportMap {
    /// The targets start here.
    folder: String,
    entries: Entries,
    /// With the folder of the importers that each is for, the longest first.
    scopes: Vec<(String, Entries)>,
    /// There, `"@std/fs": "jsr:@std/fs@1"` also covers `@std/fs/walk`.
    is_in_config: bool,
    pub(crate) has_workspace: bool,
}

impl ImportMap {
    /// Nothing without a config.
    pub(crate) fn read(root: &Path, folder: &str) -> Option<Self> {
        let (_, config) = read(root, folder)?;
        let has_workspace = config.contains_key("workspace");
        let map = path_of_map(folder, &config);
        let is_in_config = map.is_none();
        let (folder, fields) = match map {
            None => (folder.to_owned(), Some(config)),
            Some(path) => (folder_of(&path).to_owned(), read_file(root, &path)),
        };
        let fields = fields.unwrap_or_default();
        let mut scopes: Vec<(String, Entries)> = fields
            .get("scopes")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
            .filter(|(scope, _)| !scope.contains(':'))
            .map(|(scope, entries)| {
                let scope = join(&folder, scope);
                (scope.trim_end_matches('/').to_owned(), entries_of(Some(entries)))
            })
            .collect();
        scopes.sort_by_key(|(scope, _)| std::cmp::Reverse(scope.len()));
        let entries = entries_of(fields.get("imports"));
        Some(Self { folder, entries, scopes, is_in_config, has_workspace })
    }

    /// `file` is the importer, from the top of the project.
    pub(crate) fn target_of(&self, file: &str, specifier: &str) -> Option<Mapped> {
        let scopes = self.scopes.iter().filter(|(scope, _)| is_in_folder(scope, file));
        let mut lists = scopes.map(|(_, entries)| entries).chain([&self.entries]);
        lists.find_map(|entries| self.find(entries, specifier))
    }

    fn find(&self, entries: &Entries, specifier: &str) -> Option<Mapped> {
        if let Some((_, target)) = entries.iter().find(|(key, _)| key == specifier) {
            return Some(self.mapped(target));
        }
        let below = |(key, target): &(String, String)| {
            let rest = specifier.strip_prefix(&**key)?;
            let is_folder = key.ends_with('/') && target.ends_with('/');
            let is_package =
                self.is_in_config && rest.starts_with('/') && Registry::of(target).is_some();
            (is_folder || is_package).then(|| (key.len(), format!("{target}{rest}")))
        };
        let longest = entries.iter().filter_map(below).max_by_key(|(length, _)| *length);
        longest.map(|(_, target)| self.mapped(&target))
    }

    /// What the keys that stand for a folder call a file.
    pub(crate) fn names_of(&self, file: &str, path: &str) -> Vec<String> {
        let scopes = self.scopes.iter().filter(|(scope, _)| is_in_folder(scope, file));
        let entries = scopes.flat_map(|(_, entries)| entries).chain(&self.entries);
        let name = |(key, target): &(String, String)| {
            let is_folder = key.ends_with('/') && target.ends_with('/') && is_relative(target);
            let folder = is_folder.then(|| join(&self.folder, target))?;
            let folder = folder.trim_end_matches('/');
            let below =
                if folder == "." { path } else { path.strip_prefix(folder)?.strip_prefix('/')? };
            Some(format!("{key}{below}"))
        };
        entries.filter_map(name).collect()
    }

    /// Whether the import has a line of its own, which says where it leads.
    pub(crate) fn has_line_for(&self, specifier: &str) -> bool {
        let scopes = self.scopes.iter().flat_map(|(_, entries)| entries);
        scopes.chain(&self.entries).any(|(key, _)| key == specifier)
    }

    fn mapped(&self, target: &str) -> Mapped {
        if is_relative(target) {
            return Mapped::Place(join(&self.folder, target));
        }
        package_of_registry(target).map_or(Mapped::Elsewhere, Mapped::Package)
    }
}

/// `@std/assert/equals` for `jsr:@std/assert@^1.0.0/equals`.
pub(crate) fn package_of_registry(specifier: &str) -> Option<String> {
    Registry::of(specifier).map(|package| package.specifier())
}

fn entries_of(value: Option<&Value>) -> Entries {
    let entries = value.and_then(Value::as_object).into_iter().flatten();
    entries.filter_map(|(key, target)| Some((key.clone(), target.as_str()?.to_owned()))).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(is_in_config: bool, text: &str) -> ImportMap {
        let fields = parse(text).unwrap();
        ImportMap {
            folder: "web".to_owned(),
            entries: entries_of(fields.get("imports")),
            scopes: vec![("web/old".to_owned(), entries_of(fields.get("old")))],
            is_in_config,
            has_workspace: false,
        }
    }

    #[test]
    fn a_registry_has_a_range_and_a_part() {
        for (specifier, package) in [
            ("jsr:@std/assert@^1.0.0/equals", "@std/assert/equals"),
            ("jsr:/@std/assert@1/", "@std/assert/"),
            ("jsr:@std/assert", "@std/assert"),
            ("npm:chalk@5", "chalk"),
            ("npm:chalk/lib/a.js", "chalk/lib/a.js"),
        ] {
            assert_eq!(package_of_registry(specifier).as_deref(), Some(package));
        }
        for specifier in ["https://a.b/c@1", "node:fs", "./jsr:a", "jsr:"] {
            assert_eq!(package_of_registry(specifier), None, "{specifier}");
        }
    }

    #[test]
    fn imports_of_registries_are_dependencies() {
        let config = parse(
            r#"{
              "name": "@own/web", "exports": "./mod.ts", "publish": false,
              "imports": {
                "@/": "./src/", "react": "https://esm.sh/react", "preact/": "npm:/preact@10/",
                "preact/hooks": "npm:preact@10/hooks", "@std/fs": "jsr:@std/fs@^1.0.0"
              }
            }"#,
        );
        let fields = as_manifest(&config.unwrap(), None);
        let expected = parse(
            r#"{
              "name": "@own/web", "exports": "./mod.ts", "private": true,
              "dependencies": { "preact": "npm:/preact@10", "@std/fs": "jsr:@std/fs@^1.0.0" }
            }"#,
        );
        assert_eq!(fields, expected.unwrap());
    }

    #[test]
    fn a_changed_import_of_a_registry_is_a_changed_package() {
        let text = r#"{
          "imports": { "@/": "./src/", "zod": "npm:zod@3" }, "fmt": { "lineWidth": 100 }
        }"#;
        let expected =
            r#"{ "imports": { "@/": "./src/" }, "dependencies": { "zod": "npm:zod@3" } }"#;
        assert_eq!(compared_fields(text), parse(expected));
        let only_packages = r#"{ "imports": { "zod": "npm:zod@3" } }"#;
        let expected = r#"{ "dependencies": { "zod": "npm:zod@3" } }"#;
        assert_eq!(compared_fields(only_packages), parse(expected));
    }

    #[test]
    fn the_longest_key_wins() {
        let map = map(
            true,
            r#"{
              // Comments and a comma at the end are fine.
              "imports": {
                "@/": "./src/",
                "@/ui/": "../ui/",
                "@/ui/one.ts": "./one.ts",
                "own": "jsr:@own/core@^2.0.0",
                "react": "https://esm.sh/react",
              },
              "old": { "own": "./old/own.ts" },
            }"#,
        );
        let place = |path: &str| Some(Mapped::Place(path.to_owned()));
        let package = |name: &str| Some(Mapped::Package(name.to_owned()));
        for (specifier, target) in [
            ("@/a.ts", place("web/src/a.ts")),
            ("@/ui/a.ts", place("ui/a.ts")),
            ("@/ui/one.ts", place("web/one.ts")),
            ("own", package("@own/core")),
            ("own/part", package("@own/core/part")),
            ("react", Some(Mapped::Elsewhere)),
            ("react/jsx", None),
            ("owner", None),
        ] {
            assert_eq!(map.target_of("web/a.ts", specifier), target, "{specifier}");
        }
        assert_eq!(map.target_of("web/old/a.ts", "own"), place("web/old/own.ts"));
        assert_eq!(map.target_of("web/older/a.ts", "own"), package("@own/core"));
        assert_eq!(map.names_of("web/a.ts", "web/src/x/a.ts"), ["@/x/a.ts"]);
        assert_eq!(map.names_of("web/a.ts", "ui/a.ts"), ["@/ui/a.ts"]);
        assert_eq!(map.names_of("web/a.ts", "web/srcs/a.ts"), [""; 0]);
        assert!(map.has_line_for("own") && !map.has_line_for("own/part"));
    }

    #[test]
    fn a_map_of_its_own_needs_a_key_for_the_parts() {
        let text = r#"{ "imports": { "own": "jsr:@own/core@2", "fs/": "jsr:/@std/fs@1/" } }"#;
        let map = map(false, text);
        assert_eq!(map.target_of("web/a.ts", "own/part"), None);
        let walk = Some(Mapped::Package("@std/fs/walk".to_owned()));
        assert_eq!(map.target_of("web/a.ts", "fs/walk"), walk);
    }
}
