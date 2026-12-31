//! What an index depends on besides its files. If it changes, the next run
//! knows that rows are out of date.

use std::sync::Arc;

use codemap_db::SCHEMA_VERSION;
use codemap_modules::{
    Boundary, ChurnSettings, Fingerprint, Modules, PYTHON, Project, PythonModules, ResolverInputs,
    Rule, Settings, Tsconfig,
};
use codemap_project::config;
use codemap_project::{Config, Previews};
use rustc_hash::FxHashSet;

use crate::python::PythonProject;

pub fn tsconfig(config: &Config) -> Tsconfig {
    match &config.tsconfig {
        config::Tsconfig::Nearest => Tsconfig::Nearest,
        config::Tsconfig::One(path) => Tsconfig::File(path.clone()),
        config::Tsconfig::Off => Tsconfig::None,
    }
}

/// Two indexes of `commit` with the same text here hold the same rows, as far as
/// the settings decide it.
pub fn settings_of(config: &Config, commit: &str) -> String {
    let clones = serde_json::to_string(&config.clones).expect("plain values");
    format!("{}{clones}", without_inputs(config, commit))
}

/// The part of the fingerprint that comes from the settings alone.
pub(crate) fn settings(config: &Config) -> String {
    without_inputs(config, "").settings
}

fn without_inputs(config: &Config, commit: &str) -> Fingerprint {
    let nothing = ResolverInputs::default();
    with_settings(config, |settings| Fingerprint::new(settings, &nothing, commit))
}

/// To ask where an import leads, by the settings of the project.
pub fn modules(config: &Config) -> Modules {
    modules_with(config, python_of(config).as_ref())
}

pub(crate) fn modules_with(config: &Config, python: Option<&Arc<PythonProject>>) -> Modules {
    with_languages(Modules::new(&config.root, tsconfig(config)), python)
}

/// Whether imports of other languages than JavaScript are followed, too.
pub(crate) fn with_languages(modules: Modules, python: Option<&Arc<PythonProject>>) -> Modules {
    match python {
        Some(python) => modules.with_language(Arc::clone(&python.modules) as _),
        None => modules,
    }
}

/// For whoever has no list of the manifests. Finding them reads all folders.
pub(crate) fn python_of(config: &Config) -> Option<Arc<PythonProject>> {
    if config.previews.python { python(config, &python_manifests(config)) } else { None }
}

/// Files that say where the packages of Python are. Finding them reads all folders.
pub fn python_manifests(config: &Config) -> Vec<String> {
    with_settings(config, |settings| codemap_modules::find_manifests_of(&settings.project, &PYTHON))
}

/// To ask where a full name of Python leads. Nothing without the setting.
pub fn python_modules(config: &Config) -> Option<Arc<PythonModules>> {
    python_of(config).map(|python| Arc::clone(&python.modules))
}

/// Nothing without the setting. `manifests` are those of Python.
pub(crate) fn python(config: &Config, manifests: &[String]) -> Option<Arc<PythonProject>> {
    let modules =
        config.previews.python.then(|| Arc::new(PythonModules::new(&config.root, manifests)))?;
    Some(Arc::new(PythonProject::new(config.root.clone(), modules)))
}

/// `manifests` are those of the project if somebody has already looked.
pub(crate) fn read(
    config: &Config,
    known_to_git: &FxHashSet<String>,
    manifests: Option<Vec<String>>,
    commit: &str,
) -> (ResolverInputs, Fingerprint) {
    with_settings(config, |settings| {
        let inputs = ResolverInputs::read(&settings.project, known_to_git, manifests);
        let fingerprint = Fingerprint::new(settings, &inputs, commit);
        (inputs, fingerprint)
    })
}

fn with_settings<T>(config: &Config, read: impl FnOnce(&Settings) -> T) -> T {
    let project = Project {
        root: &config.root,
        tsconfig: &tsconfig(config),
        exclude_dir_names: &config.exclude_dir_names,
        exclude_tracked_dir_names: &config.exclude_tracked_dir_names,
        languages: if config.previews.python { &[&PYTHON] } else { &[] },
    };
    let boundaries: Vec<_> = config.boundaries.iter().map(boundary).collect();
    let rules: Vec<_> = config.rules.iter().map(rule).collect();
    let Previews { python, go, rust } = config.previews;
    let languages: Vec<&str> = python
        .then_some(PYTHON.name)
        .into_iter()
        .chain(go.then_some(codemap_go::LANGUAGE))
        .chain(rust.then_some(codemap_rust::LANGUAGE))
        .collect();
    read(&Settings {
        schema_version: SCHEMA_VERSION,
        project,
        include: &config.include,
        skip_bundled_files: config.skip_bundled_files,
        languages: &languages,
        boundaries: &boundaries,
        rules: &rules,
        entry_files: &config.entry_files,
        churn: ChurnSettings {
            half_life_days: config.churn.half_life_days,
            since: config.churn.since.as_deref(),
            lines: config.churn.lines,
            file: config.churn.file.as_deref(),
        },
    })
}

fn boundary(boundary: &config::Boundary) -> Boundary<'_> {
    let config::Boundary { name, from_glob, to_glob, action } = boundary;
    Boundary { name, from_glob, to_glob, action }
}

fn rule(rule: &config::Rule) -> Rule<'_> {
    match rule {
        config::Rule::BannedImport { name, from, source, message } => {
            Rule::BannedImport { name, from, source, message: message.as_deref() }
        }
        config::Rule::BannedCall { name, from, callee, message } => {
            Rule::BannedCall { name, from, callee, message: message.as_deref() }
        }
    }
}
