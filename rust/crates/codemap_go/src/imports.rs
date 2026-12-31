//! `import`. Which folder a path leads to is decided elsewhere.

use std::collections::BTreeMap;

use codemap_facts::{Import, ImportKind, ImportedName};
use gosyn::ast;
use rustc_hash::FxHashSet;

use crate::names::Package;
use crate::walk::Walk;

/// What a file has to know about the packages of its project.
pub trait Packages {
    /// The name that the files of a package give it. Nothing for one of others.
    fn name_of(&self, path: &str) -> Option<String>;

    /// The files of a package that declare a name: several if each system has its own.
    fn files_with(&self, path: &str, name: &str) -> Vec<String>;

    /// Those that do something when the package is loaded.
    fn files_that_run(&self, path: &str) -> Vec<String>;

    /// The other files of the own package that declare a name.
    fn siblings_with(&self, package: &str, name: &str) -> Vec<String>;
}

/// Nothing without the project.
impl<T: Packages> Packages for Option<T> {
    fn name_of(&self, path: &str) -> Option<String> {
        self.as_ref()?.name_of(path)
    }

    fn files_with(&self, path: &str, name: &str) -> Vec<String> {
        self.as_ref().map_or_else(Vec::new, |project| project.files_with(path, name))
    }

    fn files_that_run(&self, path: &str) -> Vec<String> {
        self.as_ref().map_or_else(Vec::new, |project| project.files_that_run(path))
    }

    fn siblings_with(&self, package: &str, name: &str) -> Vec<String> {
        self.as_ref().map_or_else(Vec::new, |project| project.siblings_with(package, name))
    }
}

/// Without a project. Then each package has most likely the name of its folder.
#[derive(Clone, Copy, Debug)]
pub struct NoPackages;

impl Packages for NoPackages {
    fn name_of(&self, _: &str) -> Option<String> {
        None
    }

    fn files_with(&self, _: &str, _: &str) -> Vec<String> {
        Vec::new()
    }

    fn files_that_run(&self, _: &str) -> Vec<String> {
        Vec::new()
    }

    fn siblings_with(&self, _: &str, _: &str) -> Vec<String> {
        Vec::new()
    }
}

impl<'a> Walk<'a> {
    pub(crate) fn import(&mut self, import: &ast::Import) {
        let path_end = self.places.end_of_token(import.path.pos);
        // A path has no `\` in it.
        let source = self.text(import.path.pos + 1, path_end - 1);
        let start = import.name.as_ref().map_or(import.path.pos, |name| name.pos);
        let (at, end) = match &import.name {
            Some(name) => self.columns(name.pos, name.pos + name.name.chars().count()),
            None => self.columns(import.path.pos, path_end),
        };
        let written = import
            .name
            .as_ref()
            .map(|name| self.text(name.pos, name.pos + name.name.chars().count()));
        let (local, kind) = match written {
            Some("_") => ("", "side-effect"),
            Some(".") => ("*", "namespace"),
            Some(name) => (name, "namespace"),
            None => (self.name_of(source), "namespace"),
        };
        let names = match kind {
            "side-effect" => serde_json::json!([]),
            _ => serde_json::json!([format!("* as {local}")]),
        };
        let (line_start, line_end) = (self.line(start), self.line(path_end - 1));
        self.facts.imports.push(Import {
            source: source.into(),
            names: names.to_string(),
            kind: ImportKind::Import,
            is_type_only: false,
            line_start,
            line_end,
            target: None,
        });
        self.facts.names.push(ImportedName {
            import: self.facts.imports.len() - 1,
            name: if kind == "namespace" { "*" } else { "" },
            name_at: at,
            name_end: end,
            local,
            at,
            end,
            start: self.places.byte(start),
            kind,
        });
        let import = self.facts.imports.len() - 1;
        if local == "*" {
            self.dot_imports.push(import);
        } else {
            self.packages.insert(local, Package { path: source, import });
        }
    }

    /// `import . "x"` brings the public names of a package, and nothing at a use of one
    /// says where it is from. Those that no package of the project has can be from any.
    pub(crate) fn add_names_of_dot_imports(&mut self, package: &str) {
        if self.dot_imports.is_empty() {
            return;
        }
        let own = self.facts.symbols.iter().filter(|one| one.parent.is_none() && one.scope == 0);
        let own: FxHashSet<&str> = own.map(|one| one.name).collect();
        let mut names: Vec<&str> = self.own_names.iter().copied().collect();
        names.retain(|name| name.starts_with(char::is_uppercase) && !own.contains(name));
        names.sort_unstable();
        for name in names {
            if !self.project.siblings_with(package, name).is_empty() {
                continue;
            }
            let source = |import: usize| &*self.facts.imports[import].source;
            let declares =
                |&import: &usize| !self.project.files_with(source(import), name).is_empty();
            let mut from: Vec<usize> = self.dot_imports.iter().copied().filter(declares).collect();
            if from.is_empty() {
                from.clone_from(&self.dot_imports);
            }
            self.taken.extend(from.into_iter().map(|import| (import, name, name)));
        }
    }

    /// The files that this one needs: those behind its imports, and those of its own
    /// package that declare a name which it uses. The second ones have no import.
    pub(crate) fn add_dependencies(&mut self, package: &str) {
        let mut files: BTreeMap<String, &'static str> = BTreeMap::new();
        #[expect(clippy::iter_over_hash_type, reason = "the files are sorted")]
        for name in std::mem::take(&mut self.own_names) {
            for file in self.project.siblings_with(package, name) {
                files.insert(file, "package");
            }
        }
        let targets = self.facts.imports.iter().filter_map(|import| import.target.clone());
        files.extend(targets.map(|file| (file, "static")));
        self.facts.dependencies = files.into_iter().collect();
    }

    /// A name that the file uses stands in its text.
    fn name_of(&self, source: &'a str) -> &'a str {
        let given = self.project.name_of(source);
        let written = given.and_then(|name| {
            let start = self.source.find(&name)?;
            Some(&self.source[start..start + name.len()])
        });
        written.unwrap_or_else(|| assumed_name(source))
    }

    /// One row for each file that an import leads to, each with the names that it has. A
    /// package of others, and names that its package doesn't have, share one that leads
    /// nowhere.
    pub(crate) fn split_imports(&mut self) {
        let names = std::mem::take(&mut self.facts.names);
        let imports = std::mem::take(&mut self.facts.imports);
        let mut names = names.into_iter().peekable();
        for (at, import) in imports.into_iter().enumerate() {
            let mut by_file: BTreeMap<Option<String>, Vec<ImportedName>> = BTreeMap::new();
            while let Some(name) = names.next_if(|name| name.import == at) {
                let files = if name.kind == "named" {
                    self.project.files_with(&import.source, name.name)
                } else {
                    self.project.files_that_run(&import.source)
                };
                if files.is_empty() {
                    by_file.entry(None).or_default().push(name);
                } else {
                    for file in files {
                        by_file.entry(Some(file)).or_default().push(name.clone());
                    }
                }
            }
            for (target, names) in by_file {
                self.facts.imports.push(Import { target, ..import.clone() });
                let import = self.facts.imports.len() - 1;
                self.facts
                    .names
                    .extend(names.into_iter().map(|name| ImportedName { import, ..name }));
            }
        }
    }
}

/// The name that a package most likely has. Only its own files say it for sure.
/// <https://pkg.go.dev/golang.org/x/tools/internal/imports#ImportPathToAssumedName>
pub(crate) fn assumed_name(path: &str) -> &str {
    let (folders, mut name) = path.rsplit_once('/').unwrap_or(("", path));
    let is_version = |name: &str| {
        name.strip_prefix('v').is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|digit| digit.is_ascii_digit())
        })
    };
    if is_version(name) && !folders.is_empty() {
        name = folders.rsplit('/').next().unwrap_or(folders);
    }
    let name = name.strip_prefix("go-").unwrap_or(name);
    let end = name.find(|c: char| !c.is_alphanumeric() && c != '_').unwrap_or(name.len());
    &name[..end]
}

#[cfg(test)]
mod tests {
    use super::assumed_name;

    #[test]
    fn a_package_has_most_likely_the_name_of_its_folder() {
        for (path, expected) in [
            ("fmt", "fmt"),
            ("net/http", "http"),
            ("github.com/go-chi/chi/v5", "chi"),
            ("gopkg.in/yaml.v3", "yaml"),
            ("github.com/mattn/go-isatty", "isatty"),
            ("github.com/a/b_c", "b_c"),
            ("v2", "v2"),
        ] {
            assert_eq!(assumed_name(path), expected, "{path}");
        }
    }
}
