//! `import`. Which folder a path leads to is decided elsewhere.

use codemap_facts::{Import, ImportKind, ImportedName};
use gosyn::ast;

use crate::names::Package;
use crate::walk::Walk;

/// What a file has to know about the packages of its project.
pub trait Packages {
    /// The name that the files of a package give it. Nothing for one of others.
    fn name_of(&self, path: &str) -> Option<&str>;
}

/// Without a project. Then each package has most likely the name of its folder.
#[derive(Clone, Copy, Debug)]
pub struct NoPackages;

impl Packages for NoPackages {
    fn name_of(&self, _: &str) -> Option<&str> {
        None
    }
}

impl Walk<'_> {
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
            None => {
                (self.project.name_of(source).unwrap_or_else(|| assumed_name(source)), "namespace")
            }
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
        self.packages.insert(local, Package { path: source, import });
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
