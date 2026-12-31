//! The folders that hold the packages of a project, as its manifests say it.

use std::path::Path;

use codemap_text::is_python_settings;
use toml::{Table, Value};

use super::around;
use crate::paths::{join, name_of};

pub(super) struct Roots {
    projects: Vec<Project>,
    /// Folders that the settings add to `sys.path`.
    added: Vec<String>,
}

struct Project {
    folder: String,
    /// Folders with packages, apart from its own.
    sources: Vec<String>,
    /// Packages that have another name than their folder.
    renamed: Vec<(String, String)>,
    builds: Builds,
    tests: Tests,
}

/// Where pytest looks for tests.
/// <https://docs.pytest.org/en/stable/reference/reference.html#confval-python_files>
#[derive(Debug, Default)]
struct Tests {
    /// `python_files`, patterns for the names of files.
    files: Vec<String>,
    /// `testpaths`, the folders that it goes through.
    folders: Vec<String>,
}

/// A package that a manifest builds.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BuiltPackage {
    /// The file that says so, `pyproject.toml` or `setup.py`.
    pub manifest: String,
    /// What others install it by, as the manifest has it.
    pub name: Option<String>,
    /// It has the classifiers of PyPI, so somebody thought of others.
    pub is_described: bool,
}

/// What the manifests in one folder say about a package.
#[derive(Default)]
struct Builds {
    package: BuiltPackage,
    does_build: bool,
    /// Nobody can upload it, or it's only there for its dependencies.
    is_private: bool,
}

/// What a manifest says about where the packages are, by its own folder.
#[derive(Debug, Default)]
struct Layout {
    sources: Vec<String>,
    /// `{"acme" = "src"}`: the package `acme` is in the folder `src`.
    renamed: Vec<(String, String)>,
    /// `apps` in `sys.path.append(os.path.join(BASE, "apps"))`, from a folder above.
    added: Vec<String>,
    tests: Tests,
}

/// The part of a manifest that decides what a file is and where imports lead, as a text
/// to compare.
pub(crate) fn layout_as_text(path: &str, text: &str) -> String {
    format!("{:?}", layout_of(path, text))
}

impl Roots {
    pub(super) fn read(root: &Path, manifests: &[String]) -> Self {
        let mut projects: Vec<Project> = Vec::new();
        let mut added: Vec<String> = Vec::new();
        let mut manifests: Vec<&String> = manifests.iter().collect();
        manifests.sort_unstable();
        for path in manifests {
            let folder = around(path);
            if is_python_settings(path) {
                let text = codemap_disk::read_to_string(&root.join(path)).unwrap_or_default();
                added.extend(layout_of(path, &text).added.iter().filter_map(|below| {
                    folders_above(folder)
                        .map(|above| join(above, below))
                        .find(|place| codemap_disk::is_dir(&root.join(place)))
                }));
                continue;
            }
            let at = projects.iter().position(|project| project.folder == folder);
            let at = at.unwrap_or_else(|| {
                projects.push(Project {
                    folder: folder.to_owned(),
                    sources: Vec::new(),
                    renamed: Vec::new(),
                    builds: Builds::default(),
                    tests: Tests::default(),
                });
                projects.len() - 1
            });
            let text = codemap_disk::read_to_string(&root.join(path)).unwrap_or_default();
            projects[at].builds.read(path, &text);
            let Layout { mut sources, renamed, tests, .. } = layout_of(path, &text);
            projects[at].tests.files.extend(tests.files);
            projects[at].tests.folders.extend(tests.folders);
            let renamed = renamed.into_iter().map(|(name, place)| (name, join(folder, &place)));
            projects[at].renamed.extend(renamed);
            sources.push("src".to_owned());
            for source in sources {
                let source = join(folder, &source);
                let is_outside = source == "." || source == folder || source.starts_with("..");
                let is_known = projects[at].sources.contains(&source);
                let path = root.join(&source);
                if !is_outside
                    && !is_known
                    && codemap_disk::is_dir(&path)
                    && !codemap_disk::exists(&path.join("__init__.py"))
                {
                    projects[at].sources.push(source);
                }
            }
        }
        Self { projects, added }
    }

    /// The innermost folder of sources that holds this one.
    pub(super) fn sources_around(&self, folder: &str) -> Option<&str> {
        let sources = self.projects.iter().flat_map(|project| &project.sources);
        sources
            .filter(|source| is_in(folder, source))
            .max_by_key(|source| source.len())
            .map(|s| &**s)
    }

    /// Whether the settings of pytest around a file name it as one with tests.
    pub(super) fn is_test_file(&self, path: &str) -> bool {
        let sets_files = |project: &&Project| {
            !project.tests.files.is_empty() && is_in(around(path), &project.folder)
        };
        let project = self.projects.iter().filter(sets_files).max_by_key(|it| it.folder.len());
        project.is_some_and(|project| project.tests.has(&project.folder, path))
    }

    /// The package that takes its files from a folder of sources, or from one with a
    /// manifest.
    pub(super) fn built_from(&self, folder: &str) -> Option<&BuiltPackage> {
        let mut projects = self.projects.iter().filter(|project| {
            project.folder == folder || project.sources.iter().any(|source| source == folder)
        });
        projects.find_map(|project| project.builds.package())
    }

    /// Of the projects around a folder, the innermost first, then of all others.
    pub(super) fn nearest_first(&self, folder: &str) -> Vec<&str> {
        let mut projects: Vec<&Project> = self.projects.iter().collect();
        projects.sort_by_key(|project| {
            let is_around = is_in(folder, &project.folder);
            (!is_around, if is_around { usize::MAX - project.folder.len() } else { 0 })
        });
        let folders = projects.iter().flat_map(|project| {
            project.sources.iter().chain([&project.folder]).map(String::as_str)
        });
        folders.chain(self.added.iter().map(String::as_str)).collect()
    }
}

impl Roots {
    /// The folder of a package that has another name.
    pub(super) fn folder_of_renamed(&self, name: &str) -> Option<&str> {
        let mut renamed = self.projects.iter().flat_map(|project| &project.renamed);
        renamed.find(|(package, _)| package == name).map(|(_, folder)| &**folder)
    }
}

impl Tests {
    fn has(&self, project: &str, path: &str) -> bool {
        let is_named = |pattern: &String| {
            if pattern.contains('/') {
                fast_glob::glob_match(format!("**/{pattern}"), path)
            } else {
                fast_glob::glob_match(pattern, name_of(path))
            }
        };
        let folder = around(path);
        let is_below = |below: &String| is_in(folder, &join(project, below));
        self.files.iter().any(is_named)
            && (self.folders.is_empty() || self.folders.iter().any(is_below))
    }
}

fn is_in(path: &str, folder: &str) -> bool {
    let rest = path.strip_prefix(folder);
    folder.is_empty() || rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// The folder itself, then the one around it, up to the root.
fn folders_above(folder: &str) -> impl Iterator<Item = &str> {
    std::iter::successors(Some(folder), |folder| (!folder.is_empty()).then(|| around(folder)))
}

fn layout_of(path: &str, text: &str) -> Layout {
    let only = |sources| Layout { sources, ..Layout::default() };
    match name_of(path) {
        _ if is_python_settings(path) => {
            Layout { added: added_by_settings(text), ..Layout::default() }
        }
        "pyproject.toml" => text.parse().map_or_default(|table| layout_of_toml(&table)),
        "setup.py" => only(sources_of_setup(text)),
        "setup.cfg" | "pytest.ini" | "tox.ini" => layout_of_ini(text),
        _ => Layout::default(),
    }
}

impl Builds {
    fn package(&self) -> Option<&BuiltPackage> {
        (self.does_build && !self.is_private).then_some(&self.package)
    }

    /// An application often has a manifest too, but no way to build a package.
    fn read(&mut self, path: &str, text: &str) {
        let (does_build, name, is_described) = match name_of(path) {
            "pyproject.toml" => {
                let Ok(table) = text.parse::<Table>() else { return };
                let classifiers = ["project.classifiers", "tool.poetry.classifiers"]
                    .map(|key| texts(at(&table, key)))
                    .concat();
                self.is_private |= classifiers.iter().any(|one| one.starts_with("Private ::"))
                    || ["tool.poetry.package-mode", "tool.uv.package"]
                        .iter()
                        .any(|key| at(&table, key).and_then(Value::as_bool) == Some(false));
                let mut names = ["project.name", "tool.poetry.name"].iter();
                let does_build = table.contains_key("build-system");
                let name = names.find_map(|key| at(&table, key)?.as_str().map(str::to_owned));
                // Without a build system, setuptools builds it if somebody asks.
                (does_build || name.is_some(), name, does_build && !classifiers.is_empty())
            }
            // It is code, so only what stands there as a text counts.
            "setup.py" | "setup.cfg" => {
                self.is_private |= text.contains("Private ::");
                let is_setup = text.contains("setup(")
                    && (text.contains("setuptools") || text.contains("distutils"));
                (is_setup, name_in_setup(text), text.contains(" :: "))
            }
            _ => return,
        };
        if does_build && !self.does_build {
            self.does_build = true;
            path.clone_into(&mut self.package.manifest);
        }
        self.package.name = self.package.name.take().or(name);
        self.package.is_described |= is_described;
    }
}

/// `name="shop"` in a `setup.py`, `name = shop` in a `setup.cfg`.
fn name_in_setup(text: &str) -> Option<String> {
    let lines = text.split(['\n', '\r', '(', ',', ')']).map(str::trim_ascii);
    let mut names = lines.filter_map(|line| {
        let name = line.strip_prefix("name")?.trim_ascii_start().strip_prefix('=')?;
        let name = name.trim_ascii().trim_matches(['"', '\'']);
        let is_name = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
        (!name.is_empty() && name.chars().all(is_name)).then(|| name.to_owned())
    });
    names.next()
}

/// `path` with dots: `tool.uv.build-backend`.
fn at<'a>(table: &'a Table, path: &str) -> Option<&'a Value> {
    let mut parts = path.split('.');
    let first = table.get(parts.next()?)?;
    parts.try_fold(first, |value, part| value.get(part))
}

/// A text, or all texts of a list.
fn texts(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::String(text)) => vec![text.clone()],
        Some(Value::Array(values)) => {
            values.iter().filter_map(|value| value.as_str().map(str::to_owned)).collect()
        }
        _ => Vec::new(),
    }
}

fn layout_of_toml(table: &Table) -> Layout {
    let mut sources = Vec::new();
    let mut renamed = Vec::new();
    for path in [
        "tool.setuptools.packages.find.where",
        "tool.pdm.build.package-dir",
        "tool.pdm.package-dir",
        "tool.uv.build-backend.module-root",
        "tool.maturin.python-source",
        "tool.pytest.ini_options.pythonpath",
    ] {
        sources.extend(texts(at(table, path)));
    }
    let folders = at(table, "tool.setuptools.package-dir").and_then(Value::as_table);
    for (package, folder) in folders.into_iter().flatten() {
        let Some(folder) = folder.as_str() else { continue };
        if package.is_empty() {
            sources.push(folder.to_owned());
        } else if package != name_of(folder) {
            renamed.push((package.clone(), folder.to_owned()));
        }
    }
    for path in ["tool.hatch.build", "tool.hatch.build.targets.wheel"] {
        let Some(build) = at(table, path) else { continue };
        // `packages = ["src/shop"]` installs `shop`.
        let packages = texts(build.get("packages"));
        sources.extend(packages.iter().map(|package| around(package).to_owned()));
        sources.extend(match build.get("sources") {
            // `"src" = ""` takes the folder away, `"src/a" = "b"` gives it another name.
            Some(Value::Table(names)) => names
                .iter()
                .filter(|(_, name)| name.as_str() == Some(""))
                .map(|(folder, _)| folder.clone())
                .collect(),
            other => texts(other),
        });
    }
    if let Some(Value::Array(packages)) = at(table, "tool.poetry.packages") {
        sources.extend(packages.iter().flat_map(|package| texts(package.get("from"))));
    }
    let words = |path| {
        let texts = texts(at(table, path)).into_iter();
        texts.flat_map(|text| words_of(&text).collect::<Vec<_>>()).collect()
    };
    let tests = Tests {
        files: words("tool.pytest.ini_options.python_files"),
        folders: words("tool.pytest.ini_options.testpaths"),
    };
    Layout { sources, renamed, tests, ..Layout::default() }
}

fn words_of(text: &str) -> impl Iterator<Item = String> {
    text.split_ascii_whitespace().map(|word| word.trim_matches(['"', '\'']).to_owned())
}

/// The last part of each folder that settings add to `sys.path`: a text in the line, or
/// in the one that gives its name a value. Where the rest of it leads, the disk knows.
fn added_by_settings(text: &str) -> Vec<String> {
    let lines = || text.split(['\n', '\r']).map(str::trim_ascii);
    let texts_in = |line: &str| -> Vec<String> {
        let parts = line.split(['"', '\'']).skip(1).step_by(2);
        parts.filter(|part| !matches!(*part, "" | "." | "..")).map(str::to_owned).collect()
    };
    let mut added = Vec::new();
    for line in lines() {
        let Some(call) = line.strip_prefix("sys.path.append(").or_else(|| {
            line.strip_prefix("sys.path.insert(")
                .and_then(|rest| rest.split_once(','))
                .map(|it| it.1)
        }) else {
            continue;
        };
        let mut parts = texts_in(call);
        let name = call.trim_ascii().trim_end_matches(')');
        if parts.is_empty() {
            let value = |line: &str| {
                let value = line.strip_prefix(name)?.trim_ascii_start().strip_prefix('=')?;
                Some(texts_in(value))
            };
            parts = lines().find_map(value).unwrap_or_default();
        }
        if !parts.is_empty() {
            added.push(parts.join("/"));
        }
    }
    added
}

/// `package_dir={"": "lib"}` and `find_packages("lib")`. It is code, so only what
/// stands there as a text counts.
fn sources_of_setup(text: &str) -> Vec<String> {
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let compact = compact.replace('\'', "\"");
    let mut sources = Vec::new();
    for start in [
        "package_dir={\"\":\"",
        "find_packages(\"",
        "find_packages(where=\"",
        "find_namespace_packages(\"",
        "find_namespace_packages(where=\"",
    ] {
        for (at, _) in compact.match_indices(start) {
            let rest = &compact[at + start.len()..];
            sources.extend(rest.split_once('"').map(|(source, _)| source.to_owned()));
        }
    }
    sources
}

fn layout_of_ini(text: &str) -> Layout {
    let mut section = "";
    let mut key = String::new();
    let mut layout = Layout::default();
    for line in text.split(['\n', '\r']) {
        let written = line.trim_ascii();
        if written.is_empty() || written.starts_with(['#', ';']) {
            continue;
        }
        if let Some(name) = written.strip_prefix('[').and_then(|name| name.strip_suffix(']')) {
            section = name;
            key.clear();
            continue;
        }
        // A line that begins with spaces goes on with the value above it.
        let value = if line.starts_with([' ', '\t']) {
            written
        } else {
            let (name, value) = written.split_once(['=', ':']).unwrap_or((written, ""));
            name.trim_ascii().clone_into(&mut key);
            value.trim_ascii()
        };
        match (section, &*key) {
            ("options", "package_dir") => {
                let (package, folder) = value.split_once('=').unwrap_or((value, ""));
                if package.trim_ascii().is_empty() && !folder.is_empty() {
                    layout.sources.push(folder.trim_ascii().to_owned());
                }
            }
            ("options.packages.find", "where") | ("pytest" | "tool:pytest", "pythonpath") => {
                layout.sources.extend(words_of(value));
            }
            ("pytest" | "tool:pytest", "python_files") => {
                layout.tests.files.extend(words_of(value));
            }
            ("pytest" | "tool:pytest", "testpaths") => {
                layout.tests.folders.extend(words_of(value));
            }
            _ => {}
        }
    }
    layout
}

#[cfg(test)]
mod tests {
    use super::added_by_settings;

    #[test]
    fn settings_add_folders_in_several_ways() {
        let cases = [
            ("sys.path.append(os.path.join(BASE, 'apps'))", "apps"),
            ("APPS = BASE / \"src\" / \"apps\"\nsys.path.insert(0, APPS)", "src/apps"),
            ("    sys.path.insert(0, str(BASE / 'lib'))", "lib"),
        ];
        for (text, expected) in cases {
            assert_eq!(added_by_settings(text), [expected], "{text}");
        }
        assert_eq!(added_by_settings("sys.path.append(BASE)\nsys.path.append('..')"), [""; 0]);
    }
}
