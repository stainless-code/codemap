//! The folders that hold the packages of a project, as its manifests say it.

use std::path::Path;

use toml::{Table, Value};

use super::around;
use crate::paths::{join, name_of};

pub(super) struct Roots {
    projects: Vec<Project>,
}

struct Project {
    folder: String,
    /// Folders with packages, apart from its own.
    sources: Vec<String>,
    /// Packages that have another name than their folder.
    renamed: Vec<(String, String)>,
    /// Others can install it.
    is_package: bool,
}

/// What a manifest says about where the packages are, by its own folder.
#[derive(Debug, Default)]
struct Layout {
    sources: Vec<String>,
    /// `{"acme" = "src"}`: the package `acme` is in the folder `src`.
    renamed: Vec<(String, String)>,
}

/// The part of a manifest that decides where imports lead, as a text to compare.
pub(crate) fn layout_as_text(path: &str, text: &str) -> String {
    format!("{:?}", layout_of(name_of(path), text))
}

impl Roots {
    pub(super) fn read(root: &Path, manifests: &[String]) -> Self {
        let mut projects: Vec<Project> = Vec::new();
        let mut manifests: Vec<&String> = manifests.iter().collect();
        manifests.sort_unstable();
        for path in manifests {
            let folder = around(path);
            let at = projects.iter().position(|project| project.folder == folder);
            let at = at.unwrap_or_else(|| {
                projects.push(Project {
                    folder: folder.to_owned(),
                    sources: Vec::new(),
                    renamed: Vec::new(),
                    is_package: false,
                });
                projects.len() - 1
            });
            let text = codemap_disk::read_to_string(&root.join(path)).unwrap_or_default();
            projects[at].is_package |= makes_package(name_of(path), &text);
            let Layout { mut sources, renamed } = layout_of(name_of(path), &text);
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
        Self { projects }
    }

    /// The innermost folder of sources that holds this one.
    pub(super) fn sources_around(&self, folder: &str) -> Option<&str> {
        let sources = self.projects.iter().flat_map(|project| &project.sources);
        sources
            .filter(|source| is_in(folder, source))
            .max_by_key(|source| source.len())
            .map(|s| &**s)
    }

    /// Whether a folder of sources, or one with a manifest, is of a project that
    /// others can install.
    pub(super) fn is_installed_from(&self, folder: &str) -> bool {
        let mut projects = self.projects.iter().filter(|project| project.is_package);
        projects.any(|project| {
            project.folder == folder || project.sources.iter().any(|source| source == folder)
        })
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
        folders.collect()
    }
}

impl Roots {
    /// The folder of a package that has another name.
    pub(super) fn folder_of_renamed(&self, name: &str) -> Option<&str> {
        let mut renamed = self.projects.iter().flat_map(|project| &project.renamed);
        renamed.find(|(package, _)| package == name).map(|(_, folder)| &**folder)
    }
}

fn is_in(path: &str, folder: &str) -> bool {
    let rest = path.strip_prefix(folder);
    folder.is_empty() || rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn layout_of(name: &str, text: &str) -> Layout {
    let only = |sources| Layout { sources, renamed: Vec::new() };
    match name {
        "pyproject.toml" => text.parse().map_or_default(|table| layout_of_toml(&table)),
        "setup.py" => only(sources_of_setup(text)),
        "setup.cfg" | "pytest.ini" | "tox.ini" => only(sources_of_ini(text)),
        _ => Layout::default(),
    }
}

/// An application often has a manifest too, but no way to build a package.
fn makes_package(name: &str, text: &str) -> bool {
    match name {
        "pyproject.toml" => text.parse().is_ok_and(|table: Table| {
            let is_private = texts(at(&table, "project.classifiers"))
                .iter()
                .any(|classifier| classifier.starts_with("Private ::"));
            let is_no_package = ["tool.poetry.package-mode", "tool.uv.package"]
                .iter()
                .any(|key| at(&table, key).and_then(Value::as_bool) == Some(false));
            table.contains_key("build-system") && !is_private && !is_no_package
        }),
        "setup.py" => text.contains("setup("),
        _ => false,
    }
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
    Layout { sources, renamed }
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

fn sources_of_ini(text: &str) -> Vec<String> {
    let mut section = "";
    let mut key = String::new();
    let mut sources = Vec::new();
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
                    sources.push(folder.trim_ascii().to_owned());
                }
            }
            ("options.packages.find", "where") | ("pytest" | "tool:pytest", "pythonpath") => {
                sources.extend(value.split_ascii_whitespace().map(str::to_owned));
            }
            _ => {}
        }
    }
    sources
}
