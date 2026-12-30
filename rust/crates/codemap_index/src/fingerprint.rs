//! What an index depends on besides its files. If it changes, the next run
//! knows that rows are out of date.

use codemap_db::SCHEMA_VERSION;
use codemap_modules::{
    Boundary, ChurnSettings, Fingerprint, Project, ResolverInputs, Rule, Settings, Tsconfig,
};
use codemap_project::Config;
use codemap_project::config;
use rustc_hash::FxHashSet;

pub(crate) fn tsconfig(config: &Config) -> Tsconfig {
    match &config.tsconfig {
        config::Tsconfig::Nearest => Tsconfig::Nearest,
        config::Tsconfig::One(path) => Tsconfig::File(path.clone()),
        config::Tsconfig::Off => Tsconfig::None,
    }
}

pub(crate) fn read(
    config: &Config,
    known_to_git: &FxHashSet<String>,
    commit: &str,
) -> (ResolverInputs, Fingerprint) {
    let project = Project {
        root: &config.root,
        tsconfig: &tsconfig(config),
        exclude_dir_names: &config.exclude_dir_names,
        exclude_tracked_dir_names: &config.exclude_tracked_dir_names,
    };
    let boundaries: Vec<_> = config.boundaries.iter().map(boundary).collect();
    let rules: Vec<_> = config.rules.iter().map(rule).collect();
    let settings = Settings {
        schema_version: SCHEMA_VERSION,
        project,
        include: &config.include,
        skip_bundled_files: config.skip_bundled_files,
        boundaries: &boundaries,
        rules: &rules,
        entry_files: &config.entry_files,
        churn: ChurnSettings {
            half_life_days: config.churn.half_life_days,
            since: config.churn.since.as_deref(),
            lines: config.churn.lines,
            file: config.churn.file.as_deref(),
        },
    };
    let inputs = ResolverInputs::read(&project, known_to_git);
    let fingerprint = Fingerprint::new(&settings, &inputs, commit);
    (inputs, fingerprint)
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
