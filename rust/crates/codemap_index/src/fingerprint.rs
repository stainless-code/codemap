//! What an index depends on besides its files. If it changes, the next run
//! knows that rows are out of date.

use std::sync::Arc;

use codemap_crates::Crates;
use codemap_db::SCHEMA_VERSION;
use codemap_modules::{
    Boundary, ChurnSettings, Fingerprint, Language, Modules, PYTHON, Project, PythonModules, RUST,
    ResolverInputs, Rule, RustModules, Settings, Tsconfig,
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

/// The languages beside JavaScript whose imports are followed, as far as the settings
/// ask for them.
#[derive(Default)]
pub(crate) struct Languages {
    pub(crate) python: Option<Arc<PythonProject>>,
    pub(crate) rust: Option<Arc<RustModules>>,
}

impl Languages {
    pub(crate) fn new(config: &Config, inputs: &ResolverInputs) -> Self {
        Self::with(config, |language| inputs.manifests_of(language).to_vec())
    }

    /// For whoever has no list of the manifests. Finding them reads all folders.
    pub(crate) fn find(config: &Config) -> Self {
        Self::with(config, |language| manifests_of(config, language))
    }

    fn with(config: &Config, manifests_of: impl Fn(&'static Language) -> Vec<String>) -> Self {
        let Previews { python, rust, .. } = config.previews;
        let python = python.then(|| {
            let modules = PythonModules::new(&config.root, &manifests_of(&PYTHON));
            Arc::new(PythonProject::new(config.root.clone(), Arc::new(modules)))
        });
        let rust = rust.then(|| Arc::new(RustModules::new(&config.root, &manifests_of(&RUST))));
        Self { python, rust }
    }

    /// Once the imports are resolved.
    pub(crate) fn crates(&self) -> Option<&Crates> {
        Some(&**self.rust.as_ref()?.crates()?)
    }

    pub(crate) fn add_to(&self, mut modules: Modules) -> Modules {
        if let Some(python) = &self.python {
            modules = modules.with_language(Arc::clone(&python.modules) as _);
        }
        if let Some(rust) = &self.rust {
            modules = modules.with_language(Arc::clone(rust) as _);
        }
        modules
    }
}

/// To ask where an import leads, by the settings of the project.
pub fn modules(config: &Config) -> Modules {
    Languages::find(config).add_to(Modules::new(&config.root, tsconfig(config)))
}

/// Files such as `pyproject.toml`, which say where modules are.
fn manifests_of(config: &Config, language: &'static Language) -> Vec<String> {
    with_settings(config, |settings| {
        codemap_modules::find_manifests_of(&settings.project, language)
    })
}

/// Files that say where the packages of Python are. Finding them reads all folders.
pub fn python_manifests(config: &Config) -> Vec<String> {
    manifests_of(config, &PYTHON)
}

/// To ask where a full name of Python leads. Nothing without the setting.
pub fn python_modules(config: &Config) -> Option<Arc<PythonModules>> {
    let python = Languages::find(config).python;
    python.map(|python| Arc::clone(&python.modules))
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
    let Previews { python, go, rust } = config.previews;
    let followed: Vec<&'static Language> =
        [(python, &PYTHON), (rust, &RUST)].iter().filter(|one| one.0).map(|one| one.1).collect();
    let project = Project {
        root: &config.root,
        tsconfig: &tsconfig(config),
        exclude_dir_names: &config.exclude_dir_names,
        exclude_tracked_dir_names: &config.exclude_tracked_dir_names,
        languages: &followed,
    };
    let boundaries: Vec<_> = config.boundaries.iter().map(boundary).collect();
    let rules: Vec<_> = config.rules.iter().map(rule).collect();
    let languages: Vec<&str> = python
        .then_some(codemap_python::LANGUAGE)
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
