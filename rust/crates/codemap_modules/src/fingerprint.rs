use std::fmt;
use std::path::Path;

use codemap_text::js;
use serde_json::{Value, json};

use crate::disk_state::{hash, hash_of_file};
use crate::inputs::{Project, ResolverInputs};
use crate::json;
use crate::paths::{real_path, relative};
use crate::tsconfig::Tsconfig;

/// The settings that the rows of an index depend on, with their defaults.
#[derive(Clone, Copy, Debug)]
pub struct Settings<'a> {
    /// `codemap_db::SCHEMA_VERSION`
    pub schema_version: &'a str,
    pub project: Project<'a>,
    pub include: &'a [String],
    pub skip_bundled_files: bool,
    pub boundaries: &'a [Boundary<'a>],
    pub rules: &'a [Rule<'a>],
    pub entry_files: &'a [String],
    pub churn: ChurnSettings<'a>,
}

#[derive(Clone, Copy, Debug)]
pub struct Boundary<'a> {
    pub name: &'a str,
    pub from_glob: &'a str,
    pub to_glob: &'a str,
    pub action: &'a str,
}

#[derive(Clone, Copy, Debug)]
pub enum Rule<'a> {
    BannedImport { name: &'a str, from: &'a str, source: &'a str, message: Option<&'a str> },
    BannedCall { name: &'a str, from: &'a str, callee: &'a str, message: Option<&'a str> },
}

#[derive(Clone, Copy, Debug)]
pub struct ChurnSettings<'a> {
    pub half_life_days: f64,
    pub since: Option<&'a str>,
    pub lines: bool,
    /// A full path.
    pub file: Option<&'a Path>,
}

/// The value of `index_fingerprint` in `meta`, with `to_string()`. Each part has
/// its own consequence if it changes, from new rules to a new index.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fingerprint {
    settings: String,
    /// The settings, and what decides where imports lead.
    extraction: String,
    boundaries: String,
    rules: String,
    entry_files: String,
    installed: String,
    /// Empty if the churn couldn't be read, so that the next run tries again.
    pub churn: String,
}

impl Fingerprint {
    /// `commit` is the one that is checked out, `""` without one.
    pub fn new(settings: &Settings, inputs: &ResolverInputs, commit: &str) -> Self {
        let Settings { boundaries, rules, entry_files, churn, .. } = settings;
        let hash_of = |value: Value| hash(&js::stringify(&value));
        let own = hash_of(settings.of_files());
        let ChurnSettings { half_life_days, since, lines, file } = churn;
        Self {
            extraction: hash_of(json!([own, inputs.fingerprint])),
            settings: own,
            boundaries: hash_of(boundaries.iter().map(Boundary::json).collect()),
            rules: hash_of(rules.iter().map(Rule::json).collect()),
            entry_files: hash_of(json!(entry_files)),
            installed: inputs.installed.clone(),
            churn: hash_of(json!([
                half_life_days,
                since,
                lines,
                file.map(Path::to_string_lossy),
                file.and_then(hash_of_file),
                commit
            ])),
        }
    }
}

impl fmt::Display for Fingerprint {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        let Self { settings, extraction, boundaries, rules, entry_files, installed, churn } = self;
        write!(
            formatter,
            "{settings}:{extraction}:{boundaries}:{rules}:{entry_files}:{installed}:{churn}"
        )
    }
}

impl Settings<'_> {
    fn of_files(&self) -> Value {
        let Self { schema_version, project, include, skip_bundled_files, .. } = self;
        let sorted = |names: &[String]| {
            let mut names = names.to_vec();
            names.sort_by(|a, b| json::compare(a, b));
            names
        };
        json!([
            schema_version.parse::<u32>().ok(),
            include,
            sorted(project.exclude_dir_names),
            sorted(project.exclude_tracked_dir_names),
            skip_bundled_files,
            match project.tsconfig {
                Tsconfig::None => None,
                Tsconfig::Nearest => Some("auto".to_owned()),
                Tsconfig::File(path) => Some(relative(&real_path(project.root), path)),
            },
        ])
    }
}

/// The names of the fields and their order are part of the hash.
impl Boundary<'_> {
    fn json(&self) -> Value {
        let Self { name, from_glob, to_glob, action } = self;
        json!({ "name": name, "from_glob": from_glob, "to_glob": to_glob, "action": action })
    }
}

impl Rule<'_> {
    fn json(&self) -> Value {
        match self {
            Self::BannedImport { name, from, source, message } => json!({
                "kind": "banned-import",
                "name": name,
                "from_glob": from,
                "source_glob": source,
                "message": message,
            }),
            Self::BannedCall { name, from, callee, message } => json!({
                "kind": "banned-call",
                "name": name,
                "from_glob": from,
                "callee_glob": callee,
                "message": message,
            }),
        }
    }
}
