//! Which folder an import of Go leads to.
//!
//! The `go.mod` files and the `go.work` say it alone, as they do for the go command:
//! a module is a folder with a name, and a package is a folder in it. Nothing is
//! downloaded and nobody runs `go`. <https://go.dev/ref/mod>

use std::path::{Path, PathBuf};
use std::sync::Arc;

use codemap_disk::Kind;
use rusqlite::Connection;

use crate::language::{GO, Language, LanguageModules, Target};
use crate::memo::SharedMemo;
use crate::paths::{join, name_of, normalize};

/// The modules of a project in Go. It remembers what it read from the disk, so each
/// run needs a new one. Several threads can ask it.
pub struct GoModules {
    root: PathBuf,
    modules: Vec<Module>,
    workspaces: Vec<Workspace>,
    folders: SharedMemo<String, Arc<[String]>>,
}

/// A folder with a `go.mod`.
#[derive(Debug)]
struct Module {
    folder: String,
    /// `example.com/shop`
    path: String,
    replaced: Vec<Place>,
}

/// A folder with a `go.work`.
#[derive(Debug)]
struct Workspace {
    folder: String,
    /// The folders of its modules.
    modules: Vec<String>,
    replaced: Vec<Place>,
}

/// Where a module is.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Place {
    path: String,
    folder: String,
}

/// What a manifest says about where packages are, by its own folder.
#[derive(Debug, Default, PartialEq, Eq)]
struct Directives {
    module: String,
    uses: Vec<String>,
    /// Only those that lead to a folder. Another version is outside anyway.
    replaced: Vec<Place>,
}

/// Whether a file has one of the names that decide where imports in Go lead.
pub fn is_go_manifest(path: &str) -> bool {
    matches!(name_of(path), "go.mod" | "go.work")
}

/// The part of a manifest that decides where imports lead, as a text to compare.
pub(crate) fn what_counts(text: &str) -> String {
    format!("{:?}", directives_of(text))
}

impl GoModules {
    /// `manifests` are all files that [`is_go_manifest`] takes.
    pub fn new(root: &Path, manifests: &[String]) -> Self {
        let root = crate::paths::real_path(root);
        let (mut modules, mut workspaces) = (Vec::new(), Vec::new());
        for manifest in manifests {
            let text = codemap_disk::read_to_string(&root.join(manifest)).unwrap_or_default();
            let Directives { module, uses, replaced } = directives_of(&text);
            let folder = around(manifest).to_owned();
            let in_project = |place: Place| {
                Some(Place { folder: folder_below(&folder, &place.folder)?, ..place })
            };
            let replaced = replaced.into_iter().filter_map(in_project).collect();
            if name_of(manifest) == "go.work" {
                let modules = uses.iter().filter_map(|used| folder_below(&folder, used)).collect();
                workspaces.push(Workspace { folder, modules, replaced });
            } else if !module.is_empty() {
                modules.push(Module { folder, path: module, replaced });
            }
        }
        // The nearest one comes first.
        modules.sort_by_key(|module: &Module| std::cmp::Reverse(module.folder.len()));
        workspaces.sort_by_key(|space: &Workspace| std::cmp::Reverse(space.folder.len()));
        Self { root, modules, workspaces, folders: SharedMemo::default() }
    }

    /// The folder of a package of the project, if it is there.
    pub fn folder_of(&self, file: &str, path: &str) -> Option<String> {
        self.place_of(file, path).filter(|folder| !self.files_in(folder).is_empty())
    }

    /// Where a package of the project would have to be.
    pub fn place_of(&self, file: &str, path: &str) -> Option<String> {
        let own = self.module_around(file);
        let near = own.into_iter().flat_map(|own| {
            let place = Place { path: own.path.clone(), folder: own.folder.clone() };
            own.replaced.iter().cloned().chain([place])
        });
        let workspace = self.workspaces.iter().find(|space| is_below(file, &space.folder));
        let shared = workspace.into_iter().flat_map(|space| {
            let used = self.modules.iter().filter(|it| space.modules.contains(&it.folder));
            let used = used.map(|it| Place { path: it.path.clone(), folder: it.folder.clone() });
            space.replaced.iter().cloned().chain(used)
        });
        self.longest(near.chain(shared), path).or_else(|| {
            // Without a `replace`, the go command takes the published version of a module
            // that the project has, too. Who works on the project means its own.
            let all = self.modules.iter();
            let all = all.map(|it| Place { path: it.path.clone(), folder: it.folder.clone() });
            self.longest(all, path)
        })
    }

    /// Of the modules that can have the package, the one with the longest name has it.
    fn longest(&self, places: impl Iterator<Item = Place>, path: &str) -> Option<String> {
        let fitting = places.filter_map(|place| {
            let rest = path.strip_prefix(&*place.path)?;
            let is_whole = rest.is_empty() || rest.starts_with('/');
            is_whole.then(|| (place.path.len(), join_folder(&place.folder, rest), place.folder))
        });
        let (_, folder, module) = fitting.max_by_key(|(length, ..)| *length)?;
        // A folder with a `go.mod` of its own is no part of the module around it.
        let inside = self.modules.iter().find(|module| is_below_or_is(&folder, &module.folder));
        inside.is_none_or(|inside| inside.folder.len() <= module.len()).then_some(folder)
    }

    fn module_around(&self, file: &str) -> Option<&Module> {
        self.modules.iter().find(|module| is_below(file, &module.folder))
    }

    /// The files of Go in a folder, as the go command sees them, with those of tests.
    pub fn files_in(&self, folder: &str) -> Arc<[String]> {
        self.folders.get(folder, || {
            let entries = codemap_disk::entries(&self.root.join(folder));
            let mut files: Vec<String> = entries
                .into_iter()
                .filter(|(name, kind)| *kind != Kind::Folder && is_go_file(name))
                .map(|(name, _)| join_folder(folder, &format!("/{name}")))
                .collect();
            files.sort_unstable();
            files.into()
        })
    }
}

impl LanguageModules for GoModules {
    fn language(&self) -> &'static Language {
        &GO
    }

    /// A package is a folder. Which of its files an import needs stands in `imports`.
    fn find(&self, file: &str, path: &str) -> Target {
        match self.place_of(file, path) {
            Some(folder) if self.files_in(&folder).is_empty() => Target::Missing,
            Some(_) => Target::Folder,
            None if is_standard(path) => Target::StandardLibrary,
            None => Target::Package,
        }
    }

    fn could_be_in(&self, file: &str, module: &str, path: &str) -> bool {
        is_go_file(path) && self.place_of(file, module).is_some_and(|place| place == around(path))
    }

    fn folders_of(&self, file: &str, module: &str) -> Vec<String> {
        self.place_of(file, module).into_iter().collect()
    }

    /// The parser writes them with the other rows of a file. It also knows files that
    /// Git ignores, and the index doesn't have those.
    fn write_edges(&self, db: &Connection, _: Option<&[String]>) -> rusqlite::Result<()> {
        db.execute(
            "DELETE FROM dependencies
             WHERE from_path IN (SELECT path FROM files WHERE language = 'go')
               AND NOT EXISTS (SELECT 1 FROM files f WHERE f.path = to_path)",
            [],
        )?;
        Ok(())
    }
}

/// The go command leaves out files that begin with `_` or `.`.
pub fn is_go_file(path: &str) -> bool {
    let name = name_of(path);
    name.ends_with(".go") && !name.starts_with(['_', '.'])
}

/// Only names with a dot in their first part can be downloaded.
fn is_standard(path: &str) -> bool {
    !path.split('/').next().is_some_and(|first| first.contains('.'))
}

/// Reads the lines that count: `module`, `use` and `replace`, alone or in brackets.
fn directives_of(text: &str) -> Directives {
    let mut found = Directives::default();
    let mut open = None;
    for line in text.lines() {
        let line = line.split("//").next().unwrap_or_default();
        let mut words = line.split_ascii_whitespace().map(|word| word.trim_matches(['"', '`']));
        let directive = match (open, words.clone().next()) {
            (_, None) => continue,
            (Some(_), Some(")")) => {
                open = None;
                continue;
            }
            (Some(open), _) => open,
            (None, Some(first)) => {
                words.next();
                let is_block = first.ends_with('(') || words.clone().next() == Some("(");
                let first = first.trim_end_matches('(');
                if is_block {
                    open = Some(first);
                    continue;
                }
                first
            }
        };
        match directive {
            "module" => found.module = words.next().unwrap_or_default().to_owned(),
            "use" => found.uses.extend(words.next().map(str::to_owned)),
            "replace" => {
                let path = words.next().unwrap_or_default();
                let target = words.skip_while(|word| *word != "=>").nth(1).unwrap_or_default();
                if target.starts_with("./") || target.starts_with("../") {
                    let (path, folder) = (path.to_owned(), target.to_owned());
                    found.replaced.push(Place { path, folder });
                }
            }
            _ => {}
        }
    }
    found
}

/// `../store` seen from a folder of the project. Nothing for one outside of it.
fn folder_below(folder: &str, relative: &str) -> Option<String> {
    let found = if folder.is_empty() { normalize(relative) } else { join(folder, relative) };
    match &*found {
        "." | "./" => Some(String::new()),
        found if found.starts_with("..") => None,
        found => Some(found.trim_end_matches('/').to_owned()),
    }
}

/// `rest` begins with `/`, or is empty.
fn join_folder(folder: &str, rest: &str) -> String {
    if folder.is_empty() {
        rest.trim_start_matches('/').to_owned()
    } else {
        format!("{folder}{rest}")
    }
}

fn is_below(path: &str, folder: &str) -> bool {
    folder.is_empty() || path.strip_prefix(folder).is_some_and(|rest| rest.starts_with('/'))
}

fn is_below_or_is(path: &str, folder: &str) -> bool {
    path == folder || is_below(path, folder)
}

/// The folder around a file, `""` for the root.
fn around(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn project(files: &[(&str, &str)]) -> (tempfile::TempDir, GoModules) {
        let folder = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let path = folder.path().join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        let manifests: Vec<String> = files
            .iter()
            .map(|(path, _)| (*path).to_owned())
            .filter(|path| is_go_manifest(path))
            .collect();
        let modules = GoModules::new(folder.path(), &manifests);
        (folder, modules)
    }

    #[test]
    fn a_module_has_the_packages_below_it() {
        let (_folder, modules) = project(&[
            ("go.mod", "module example.com/shop // a name\n\ngo 1.27\n"),
            ("main.go", ""),
            ("store/open.go", ""),
            ("docs/readme.md", ""),
        ]);
        let folder = |path: &str| modules.folder_of("main.go", path);
        assert_eq!(folder("example.com/shop"), Some(String::new()));
        assert_eq!(folder("example.com/shop/store"), Some("store".to_owned()));
        for (path, expected) in [
            ("example.com/shop/docs", Target::Missing),
            ("example.com/shop/gone", Target::Missing),
            // It only ends like a folder of the project, or begins like its name.
            ("example.com/other/store", Target::Package),
            ("example.com/shopping/store", Target::Package),
            ("store", Target::StandardLibrary),
            ("net/http", Target::StandardLibrary),
        ] {
            assert_eq!(folder(path), None, "{path}");
            assert_eq!(LanguageModules::find(&modules, "main.go", path), expected, "{path}");
        }
    }

    #[test]
    fn a_replaced_module_is_a_folder_of_the_project() {
        let (_folder, modules) = project(&[
            (
                "app/go.mod",
                "module example.com/app\nreplace (\n\texample.com/log v1.2.0 => ../log\n\t\"example.com/far\" => example.com/fork v1.0.0\n)\nreplace example.com/out => ../../out\nreplace example.com/all => ../\n",
            ),
            ("app/main.go", ""),
            ("log/go.mod", "module example.com/log\n"),
            ("log/text/write.go", ""),
            ("go.mod", "module example.com/all\n"),
            ("names/names.go", ""),
        ]);
        let folder = |path: &str| modules.folder_of("app/main.go", path);
        assert_eq!(folder("example.com/log/text"), Some("log/text".to_owned()));
        assert_eq!(folder("example.com/all/names"), Some("names".to_owned()));
        assert_eq!(folder("example.com/far"), None);
        assert_eq!(folder("example.com/out"), None);
    }

    /// The longest name wins, and a folder with its own `go.mod` isn't in the outer one.
    #[test]
    fn the_modules_of_a_workspace_see_each_other() {
        let (_folder, modules) = project(&[
            ("go.work", "go 1.27\n\nuse (\n\t.\n\t./api\n)\nuse ./client/v3\n"),
            ("go.mod", "module example.com/db\n"),
            ("main.go", ""),
            ("api/go.mod", "module example.com/db/api/v3\n"),
            ("api/key/key.go", ""),
            ("client/v3/go.mod", "module example.com/db/client/v3\n"),
            ("client/v3/call.go", ""),
        ]);
        let folder = |path: &str| modules.folder_of("client/v3/call.go", path);
        assert_eq!(folder("example.com/db"), Some(String::new()));
        assert_eq!(folder("example.com/db/api/v3/key"), Some("api/key".to_owned()));
        assert_eq!(folder("example.com/db/client/v3"), Some("client/v3".to_owned()));
        // Nobody can import it by its folder.
        assert_eq!(folder("example.com/db/api/key"), None);
    }

    /// An example of a library most often has a `go.mod` of its own.
    #[test]
    fn a_module_without_a_link_still_means_the_one_of_the_project() {
        let (_folder, modules) = project(&[
            ("go.mod", "module example.com/lib\n"),
            ("lib.go", ""),
            ("examples/go.mod", "module examples\nrequire example.com/lib v1.0.0\n"),
            ("examples/one/main.go", ""),
        ]);
        let folder = |path: &str| modules.folder_of("examples/one/main.go", path);
        assert_eq!(folder("example.com/lib"), Some(String::new()));
        assert_eq!(folder("examples/one"), Some("examples/one".to_owned()));
    }

    #[test]
    fn versions_and_comments_make_no_new_index() {
        let one = "module a.b/c\n\nrequire x.y/z v1.0.0\nreplace x.y/z => ./z\n";
        let two = "// Text\nmodule \"a.b/c\"\ngo 1.27\nrequire (\n\tx.y/z v1.1.0 // indirect\n)\nreplace x.y/z v1.1.0 => ./z\n";
        assert_eq!(what_counts(one), what_counts(two));
        assert_ne!(what_counts(one), what_counts(&one.replace("./z", "./y")));
    }

    #[test]
    fn some_files_are_none_of_the_package() {
        let (_folder, modules) = project(&[
            ("a.go", ""),
            ("a_test.go", ""),
            ("_b.go", ""),
            (".c.go", ""),
            ("d.txt", ""),
        ]);
        assert_eq!(*modules.files_in(""), ["a.go".to_owned(), "a_test.go".to_owned()]);
    }
}
