//! The settings that `settings.ts` prints. The tests of `codemap_modules` read
//! them too.

use std::path::{Path, PathBuf};

use codemap_modules::{
    Boundary, ChurnSettings, Fingerprint, Project, ResolverInputs, Rule, Settings, Tsconfig,
};
use rustc_hash::FxHashSet;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Given {
    schema_version: u32,
    include: Vec<String>,
    exclude_dir_names: Vec<String>,
    exclude_tracked_dir_names: Vec<String>,
    skip_bundled_files: bool,
    tsconfig_path: Option<String>,
    boundaries: Vec<GivenBoundary>,
    rules: Vec<GivenRule>,
    entry_files: Vec<String>,
    churn: GivenChurn,
    git_files: FxHashSet<String>,
    commit: String,
}

#[derive(Deserialize)]
struct GivenBoundary {
    name: String,
    from_glob: String,
    to_glob: String,
    action: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum GivenRule {
    BannedImport { name: String, from_glob: String, source_glob: String, message: Option<String> },
    BannedCall { name: String, from_glob: String, callee_glob: String, message: Option<String> },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GivenChurn {
    half_life_days: f64,
    since: Option<String>,
    lines: bool,
    file: Option<PathBuf>,
}

impl Given {
    pub(crate) fn tsconfig(&self) -> Tsconfig {
        match self.tsconfig_path.as_deref() {
            None => Tsconfig::None,
            Some("auto") => Tsconfig::Nearest,
            Some(path) => Tsconfig::File(PathBuf::from(path)),
        }
    }

    pub(crate) fn read_inputs(&self, root: &Path) -> (ResolverInputs, Fingerprint) {
        let project = Project {
            root,
            tsconfig: &self.tsconfig(),
            exclude_dir_names: &self.exclude_dir_names,
            exclude_tracked_dir_names: &self.exclude_tracked_dir_names,
            languages: &[],
        };
        let boundaries: Vec<_> = self.boundaries.iter().map(GivenBoundary::borrowed).collect();
        let rules: Vec<_> = self.rules.iter().map(GivenRule::borrowed).collect();
        let settings = Settings {
            schema_version: &self.schema_version.to_string(),
            project,
            include: &self.include,
            skip_bundled_files: self.skip_bundled_files,
            languages: &[],
            boundaries: &boundaries,
            rules: &rules,
            entry_files: &self.entry_files,
            churn: ChurnSettings {
                half_life_days: self.churn.half_life_days,
                since: self.churn.since.as_deref(),
                lines: self.churn.lines,
                file: self.churn.file.as_deref(),
            },
        };
        let inputs = ResolverInputs::read(&project, &self.git_files, None);
        let fingerprint = Fingerprint::new(&settings, &inputs, &self.commit);
        (inputs, fingerprint)
    }
}

impl GivenBoundary {
    fn borrowed(&self) -> Boundary<'_> {
        let Self { name, from_glob, to_glob, action } = self;
        Boundary { name, from_glob, to_glob, action }
    }
}

impl GivenRule {
    fn borrowed(&self) -> Rule<'_> {
        match self {
            Self::BannedImport { name, from_glob, source_glob, message } => Rule::BannedImport {
                name,
                from: from_glob,
                source: source_glob,
                message: message.as_deref(),
            },
            Self::BannedCall { name, from_glob, callee_glob, message } => Rule::BannedCall {
                name,
                from: from_glob,
                callee: callee_glob,
                message: message.as_deref(),
            },
        }
    }
}
