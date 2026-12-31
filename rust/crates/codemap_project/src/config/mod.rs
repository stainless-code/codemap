//! What a project sets in `.codemap/config.json`, `config.ts` or `config.js`.

mod check;
mod compare;
mod source;
mod text;

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use codemap_text::{has_go_ending, has_python_ending, js};
use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};

use crate::{Refusal, paths, scripts, state};
pub use check::settings_schema;
pub use source::{Source, find};

const DEFAULT_INCLUDE: [&str; 23] = [
    "**/*.{ts,tsx,js,jsx,cjs,mjs,mts,cts}",
    "**/*.{vue,svelte,astro}",
    "**/*.css",
    "**/*.{md,mdx,mdc}",
    "**/*.{json,yml,yaml,toml,prisma}",
    "**/deno.jsonc",
    "**/*.sh",
    "**/.*rc",
    "**/Dockerfile*",
    "**/Makefile",
    "**/pre-commit",
    "**/pre-push",
    "**/commit-msg",
    // Tools keep passwords and tokens in these.
    "!**/.npmrc",
    "!**/.netrc",
    "!**/.pypirc",
    "!**/.terraformrc",
    "!**/.curlrc",
    "!**/.wgetrc",
    "!**/.envrc",
    "!**/.*shrc",
    "!**/credentials.toml",
    "!**/secrets.toml",
];

/// Each with its setting: `python`, `go`, `rust` and `moreLanguages`.
const PYTHON_INCLUDE: &[&str] = &["**/*.{py,pyi}"];
/// Without the copies of packages, also if Git tracks them. `go build ./...` takes the
/// same: code in `vendor` itself is one's own.
const GO_INCLUDE: &[&str] = &["**/*.go", "!**/vendor/*/**/*.go"];
const RUST_INCLUDE: &[&str] = &["**/*.rs"];
const MORE_INCLUDE: &[&str] = &["**/*.java"];
/// Where Python keeps installed packages and what it makes itself.
const PYTHON_EXCLUDE: [&str; 6] =
    ["__pycache__", ".venv", "venv", "site-packages", ".tox", ".mypy_cache"];
/// Where Cargo builds, and copies of the packages that a project uses.
const RUST_EXCLUDE: [&str; 2] = ["target", "vendor"];

pub const DEFAULT_EXCLUDE: [&str; 13] = [
    "node_modules",
    ".git",
    "audit-cache",
    "dist",
    "build",
    ".next",
    ".output",
    "coverage",
    "storybook-static",
    ".turbo",
    ".cache",
    ".parcel-cache",
    "vendor",
];

/// Without a setting, these also leave out files that Git tracks.
const ALWAYS_EXCLUDE: [&str; 3] = ["node_modules", ".git", "audit-cache"];

const MIN_CLONE_TOKENS: u64 = 40;
const HALF_LIFE_DAYS: f64 = 90.0;

/// The languages beside JavaScript that are read: Python and Go, and each other one if
/// somebody asks for it, because those are previews.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[expect(clippy::struct_excessive_bools, reason = "each one is a setting of its own")]
pub struct Languages {
    pub python: bool,
    pub go: bool,
    pub rust: bool,
    /// Those of `codemap_structure`.
    pub more: bool,
}

impl Languages {
    pub const ALL: Self = Self { python: true, go: true, rust: true, more: true };

    fn of(user: &UserConfig) -> Self {
        Self {
            python: user.python != Some(false),
            go: user.go != Some(false),
            rust: user.rust == Some(true),
            more: user.more_languages == Some(true),
        }
    }

    fn include(self) -> impl Iterator<Item = &'static str> {
        let all = [
            (self.python, PYTHON_INCLUDE),
            (self.go, GO_INCLUDE),
            (self.rust, RUST_INCLUDE),
            (self.more, MORE_INCLUDE),
        ];
        all.into_iter().filter(|(is_on, _)| *is_on).flat_map(|(_, include)| include).copied()
    }

    fn exclude(self) -> impl Iterator<Item = &'static str> {
        let all = [(self.python, &PYTHON_EXCLUDE[..]), (self.rust, &RUST_EXCLUDE[..])];
        all.into_iter().filter(|(is_on, _)| *is_on).flat_map(|(_, names)| names).copied()
    }

    /// Whether a file has code of one of them.
    pub fn have(self, root: &Path, path: &str) -> bool {
        let ending = path.rsplit('/').next().and_then(|name| name.rsplit_once('.'));
        let is = |one: &str| ending.is_some_and(|(_, ending)| ending.eq_ignore_ascii_case(one));
        let is_script = || ending.is_none() && scripts::runs_python(&root.join(path));
        self.python && (has_python_ending(path) || is_script())
            || self.go && has_go_ending(path)
            || self.rust && is("rs")
            || self.more && is("java")
    }
}

/// All settings, with the defaults filled in and full paths.
#[derive(Clone, Debug)]
pub struct Config {
    pub root: PathBuf,
    pub state_dir: PathBuf,
    pub database: PathBuf,
    pub include: Vec<String>,
    pub exclude_dir_names: Vec<String>,
    /// Those that also leave out files that Git tracks.
    pub exclude_tracked_dir_names: Vec<String>,
    pub skip_bundled_files: bool,
    pub languages: Languages,
    pub tsconfig: Tsconfig,
    pub clones: Clones,
    pub churn: Churn,
    pub boundaries: Vec<Boundary>,
    pub rules: Vec<Rule>,
    pub entry_files: Vec<String>,
    pub test_reads: Vec<TestReads>,
    /// Whether a question brings the index up to date first.
    pub auto_index: bool,
    /// Whether the index remembers when a recipe ran last.
    pub recipe_recency: bool,
    /// Those that `codemap apply --yes` may run. Empty means all.
    pub auto_apply_recipes: Vec<String>,
    /// What the file says, without the options of the command line.
    pub configured: Configured,
    /// When the file was read, in milliseconds since 1970.
    pub loaded_at: i64,
    /// What the file says, to resolve it for another commit.
    pub user: UserConfig,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Tsconfig {
    /// Each file uses the nearest one.
    Nearest,
    One(PathBuf),
    /// No aliases at all.
    Off,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clones {
    pub enabled: bool,
    pub min_tokens: u64,
    pub mode: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Configured {
    pub clones: ConfiguredClones,
    pub churn_lines: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfiguredClones {
    pub enabled: Option<bool>,
    pub min_tokens: u64,
    pub mode: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Churn {
    pub half_life_days: f64,
    pub since: Option<String>,
    pub lines: bool,
    pub file: Option<PathBuf>,
}

/// A test that reads files instead of importing them.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct TestReads {
    pub test: String,
    /// Patterns for `GLOB` in SQLite.
    pub globs: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Boundary {
    pub name: String,
    pub from_glob: String,
    pub to_glob: String,
    #[serde(default = "deny")]
    pub action: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Rule {
    BannedImport {
        name: String,
        #[serde(default = "every_file")]
        from: String,
        source: String,
        message: Option<String>,
    },
    BannedCall {
        name: String,
        #[serde(default = "every_file")]
        from: String,
        callee: String,
        message: Option<String>,
    },
}

/// A question whose rows are counted against a limit.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
pub struct Gate {
    #[serde(deserialize_with = "trimmed")]
    pub name: String,
    #[serde(default, deserialize_with = "trimmed_if_set", skip_serializing_if = "Option::is_none")]
    pub recipe: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub params: Option<Map<String, Value>>,
    #[serde(default, deserialize_with = "trimmed_if_set", skip_serializing_if = "Option::is_none")]
    pub sql: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<GateScope>,
    #[serde(default, deserialize_with = "whole", skip_serializing_if = "Option::is_none")]
    pub max: Option<u64>,
    pub level: GateLevel,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GateScope {
    #[default]
    All,
    /// Only what wasn't there at the base.
    Introduced,
    /// Only what is in a file that was changed since the base.
    Changed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum GateLevel {
    Error,
    Warning,
    Note,
}

impl GateLevel {
    pub fn name(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warning => "warning",
            Self::Note => "note",
        }
    }
}

fn trimmed<'de, D: Deserializer<'de>>(value: D) -> Result<String, D::Error> {
    String::deserialize(value).map(|text| js::trim(&text).to_owned())
}

fn trimmed_if_set<'de, D: Deserializer<'de>>(value: D) -> Result<Option<String>, D::Error> {
    trimmed(value).map(Some)
}

/// `3.0` is the same number as `3`.
#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "checked to be one")]
fn whole<'de, D: Deserializer<'de>>(value: D) -> Result<Option<u64>, D::Error> {
    f64::deserialize(value).map(|number| Some(number as u64))
}

fn deny() -> String {
    "deny".to_owned()
}

fn every_file() -> String {
    "*".to_owned()
}

/// Options of the command line that go before the file.
#[derive(Clone, Debug, Default)]
pub struct Overrides {
    pub clones: bool,
    pub churn_lines: bool,
    pub churn_since: Option<String>,
}

/// Those settings of the file that are used so far. All are checked. Written as
/// JSON, they are the same settings for another program.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UserConfig {
    pub gates: Vec<Gate>,
    database_path: Option<String>,
    include: Option<Vec<String>>,
    exclude_dir_names: Option<Vec<String>>,
    skip_bundled_files: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    python: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    go: Option<bool>,
    rust: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    more_languages: Option<bool>,
    #[serde(skip_serializing_if = "TsconfigPath::is_not_set")]
    tsconfig_path: TsconfigPath,
    clones: UserClones,
    churn: UserChurn,
    boundaries: Vec<Boundary>,
    rules: Vec<Rule>,
    entry_files: Vec<String>,
    test_reads: Vec<TestReads>,
    auto_index: Option<bool>,
    recipe_recency: Option<bool>,
    apply: UserApply,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct UserApply {
    auto_apply_recipes: Vec<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct UserClones {
    enabled: Option<bool>,
    min_tokens: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct UserChurn {
    half_life_days: Option<f64>,
    since: Option<String>,
    lines: Option<bool>,
    file: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(untagged)]
enum TsconfigPath {
    #[default]
    NotSet,
    Null,
    Path(String),
}

impl TsconfigPath {
    fn is_not_set(&self) -> bool {
        *self == Self::NotSet
    }
}

impl<'de> Deserialize<'de> for TsconfigPath {
    fn deserialize<D: Deserializer<'de>>(value: D) -> Result<Self, D::Error> {
        Ok(Option::deserialize(value)?.map_or(Self::Null, Self::Path))
    }
}

impl Config {
    /// `file` is the option `--config`. A file that isn't there counts as
    /// empty. `warn` gets one line for each remark.
    pub fn load(
        root: &Path,
        state_dir: &Path,
        file: Option<&Path>,
        overrides: &Overrides,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Self, Refusal> {
        let user = match find(state_dir, file)? {
            Some(file) => UserConfig::read(&file, root, warn)?,
            None => UserConfig::default(),
        };
        Self::resolve(root, state_dir, user, overrides, warn)
    }

    /// Fills in the defaults and full paths.
    pub fn resolve(
        root: &Path,
        state_dir: &Path,
        user: UserConfig,
        overrides: &Overrides,
        warn: &mut dyn FnMut(&str),
    ) -> Result<Self, Refusal> {
        let state_dir = &paths::canonical(state_dir);
        let settings = user.clone();
        let is_custom = user.exclude_dir_names.is_some();
        let languages = Languages::of(&user);
        let exclude = user.exclude_dir_names.unwrap_or_else(|| {
            let mut names = owned(&DEFAULT_EXCLUDE);
            names.extend(languages.exclude().map(str::to_owned));
            names
        });
        let (min_tokens, mode) = (clone_tokens(user.clones.min_tokens), "strict".to_owned());
        Ok(Self {
            database: match user.database_path.filter(|path| !path.is_empty()) {
                Some(path) => paths::resolve(root, path),
                None => state_dir.join(state::DATABASE),
            },
            include: match user.include {
                Some(patterns) => with_contents(&patterns, |folder| {
                    codemap_disk::is_dir(&paths::resolve(root, folder))
                }),
                None => default_include(languages),
            },
            exclude_tracked_dir_names: if is_custom {
                exclude.clone()
            } else {
                owned(&ALWAYS_EXCLUDE)
            },
            exclude_dir_names: exclude,
            skip_bundled_files: user.skip_bundled_files != Some(false),
            languages,
            tsconfig: tsconfig(root, user.tsconfig_path)?,
            configured: Configured {
                clones: ConfiguredClones {
                    enabled: user.clones.enabled,
                    min_tokens,
                    mode: mode.clone(),
                },
                churn_lines: user.churn.lines,
            },
            clones: Clones {
                enabled: overrides.clones || user.clones.enabled == Some(true),
                min_tokens,
                mode,
            },
            churn: churn(root, user.churn, user.clones.enabled, overrides, warn),
            boundaries: user.boundaries,
            rules: user.rules,
            entry_files: user.entry_files,
            test_reads: user.test_reads,
            auto_index: user.auto_index != Some(false),
            recipe_recency: user.recipe_recency != Some(false),
            auto_apply_recipes: user.apply.auto_apply_recipes,
            loaded_at: now(),
            user: settings,
            root: root.to_owned(),
            state_dir: state_dir.to_owned(),
        })
    }
}

fn default_include(languages: Languages) -> Vec<String> {
    let mut include = owned(&DEFAULT_INCLUDE);
    include.extend(languages.include().map(str::to_owned));
    include
}

/// Whether nobody has set `include`.
pub fn is_default_include(include: &[String]) -> bool {
    let added = Languages::ALL.include().filter(|one| include.iter().any(|all| all == one));
    include
        .split_at_checked(DEFAULT_INCLUDE.len())
        .is_some_and(|(default, others)| default == DEFAULT_INCLUDE && others.iter().eq(added))
}

fn owned(texts: &[&str]) -> Vec<String> {
    texts.iter().map(|text| (*text).to_owned()).collect()
}

/// Milliseconds since 1970.
fn now() -> i64 {
    let passed = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default();
    i64::try_from(passed.as_millis()).unwrap_or(i64::MAX)
}

#[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "checked to be one")]
fn clone_tokens(setting: Option<f64>) -> u64 {
    setting.map_or(MIN_CLONE_TOKENS, |tokens| tokens as u64)
}

fn churn(
    root: &Path,
    user: UserChurn,
    clones: Option<bool>,
    overrides: &Overrides,
    warn: &mut dyn FnMut(&str),
) -> Churn {
    if overrides.clones && clones == Some(false) {
        warn("[clones] CLI override: enabled despite config clones.enabled=false");
    }
    if overrides.churn_lines && user.lines == Some(false) {
        warn("[churn] CLI override: enabled despite config churn.lines=false");
    }
    let given = overrides.churn_since.as_ref().filter(|since| !since.is_empty());
    if let (Some(given), Some(configured)) = (given, &user.since)
        && given != configured
    {
        warn(&format!("[churn] CLI override: --churn-since {given} (config churn.since ignored)"));
    }
    Churn {
        half_life_days: user.half_life_days.unwrap_or(HALF_LIFE_DAYS),
        since: given.cloned().or(user.since),
        lines: overrides.churn_lines || user.lines == Some(true),
        file: user.file.map(|file| paths::resolve(root, file)),
    }
}

fn tsconfig(root: &Path, setting: TsconfigPath) -> Result<Tsconfig, Refusal> {
    let setting = match setting {
        TsconfigPath::NotSet => return Ok(Tsconfig::Nearest),
        TsconfigPath::Null => return Ok(Tsconfig::Off),
        TsconfigPath::Path(setting) => setting,
    };
    let path = paths::resolve(root, &setting);
    match codemap_disk::metadata(&path) {
        Err(_) => Err(Refusal(format!(
            r#"Codemap config: tsconfigPath "{setting}" does not exist (looked for {}). Fix the path or remove the setting."#,
            path.display()
        ))),
        Ok(found) if found.is_dir() => Err(Refusal(format!(
            r#"Codemap config: tsconfigPath "{setting}" is a folder, not a tsconfig file. Name the tsconfig file or remove the setting."#
        ))),
        Ok(_) => Ok(Tsconfig::One(path)),
    }
}

/// A pattern that names a folder stands for everything in it.
fn with_contents(patterns: &[String], is_folder: impl Fn(&str) -> bool) -> Vec<String> {
    let with_contents = |pattern: &String| {
        let body = pattern.strip_prefix('!').unwrap_or(pattern);
        if body.ends_with('/') {
            return format!("{pattern}**");
        }
        let names_folder = plain_path(pattern).is_some_and(&is_folder);
        if names_folder { format!("{pattern}/**") } else { pattern.clone() }
    };
    patterns.iter().map(with_contents).collect()
}

/// Of a pattern that has no other meaning than one path.
fn plain_path(pattern: &str) -> Option<&str> {
    let body = pattern.strip_prefix('!').unwrap_or(pattern);
    let path = body.strip_prefix("./").unwrap_or(body);
    (!path.contains(['*', '?', '[', ']', '{', '}'])).then(|| path.trim_start_matches('/'))
}

/// Which files of a commit count, before they are on the disk.
#[derive(Debug)]
pub(crate) struct FileSettings {
    pub(crate) include: Vec<String>,
    /// Also those that Git tracks.
    pub(crate) exclude_dir_names: Vec<String>,
    pub(crate) skip_bundled_files: bool,
    pub(crate) languages: Languages,
}

impl UserConfig {
    /// The paths in `include` that mean everything below, if they are folders.
    pub fn included_paths(&self) -> impl Iterator<Item = &str> {
        self.include.iter().flatten().filter_map(|pattern| plain_path(pattern))
    }

    /// `is_folder` gets paths below the project.
    pub(crate) fn file_settings(&self, is_folder: impl Fn(&str) -> bool) -> FileSettings {
        FileSettings {
            include: self.include.as_ref().map_or_else(
                || default_include(Languages::of(self)),
                |all| with_contents(all, is_folder),
            ),
            exclude_dir_names: self
                .exclude_dir_names
                .clone()
                .unwrap_or_else(|| owned(&ALWAYS_EXCLUDE)),
            skip_bundled_files: self.skip_bundled_files != Some(false),
            languages: Languages::of(self),
        }
    }

    /// The tsconfig that it names, for a project in this folder.
    pub fn tsconfig_in(&self, root: &Path) -> Tsconfig {
        match &self.tsconfig_path {
            TsconfigPath::NotSet => Tsconfig::Nearest,
            TsconfigPath::Null => Tsconfig::Off,
            TsconfigPath::Path(path) => Tsconfig::One(paths::resolve(root, path)),
        }
    }
}

fn parse(
    name: &str,
    mut settings: Value,
    warn: &mut dyn FnMut(&str),
) -> Result<UserConfig, Refusal> {
    if let Some(settings) = settings.as_object_mut() {
        for (key, reason) in check::REMOVED {
            if settings.shift_remove(key).is_some() {
                warn(&format!(r#"{name}: "{key}" has no effect any more. {reason}. Delete it."#));
            }
        }
    }
    check::check(&settings).map_err(|problems| Refusal(format!("{name}: {problems}")))?;
    serde_json::from_value(settings).map_err(|error| Refusal(format!("{name}: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The expected settings come from the TypeScript version, which reads the
    /// same file in `src/config-cases.test.ts`.
    #[test]
    fn reads_every_config_like_the_typescript_version() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../tests/configs.json")).unwrap();
        let root = Path::new(if cfg!(windows) { r"C:\project" } else { "/project" });
        let mut wrong = Vec::new();
        for case in cases {
            let mut warnings = Vec::new();
            let mut warn = |line: &str| warnings.push(line.to_owned());
            let is = parse("Codemap config", case["config"].clone(), &mut warn)
                .and_then(|user| {
                    // As another program gets them.
                    let user =
                        serde_json::from_str(&serde_json::to_string(&user).unwrap()).unwrap();
                    let state = root.join(".codemap");
                    Config::resolve(root, &state, user, &Overrides::default(), &mut warn)
                })
                .map_or_else(
                    |refusal| Value::from(refusal.0.replace(r"C:\project\", "/project/")),
                    |config| {
                        serde_json::json!({
                            "database": paths::below(root, &config.database),
                            "include": config.include,
                            "exclude": config.exclude_dir_names,
                            "excludeTracked": config.exclude_tracked_dir_names,
                            "skipBundledFiles": config.skip_bundled_files,
                            "clones": config.clones,
                            "configured": config.configured,
                            "churn": [
                                config.churn.half_life_days, config.churn.since, config.churn.lines,
                                config.churn.file.map(|file| paths::below(root, &file)),
                            ],
                            "boundaries": config.boundaries.iter().map(|rule| {
                                [&rule.name, &rule.from_glob, &rule.to_glob, &rule.action]
                            }).collect::<Vec<_>>(),
                            "rules": config.rules.iter().map(rule_values).collect::<Vec<_>>(),
                            "entryFiles": config.entry_files,
                        })
                    },
                );
            // `90` and `90.0` are the same number, but not for `Value`.
            let is: Value = serde_json::from_str(&codemap_text::js::stringify(&is)).unwrap();
            if is != case["is"] || Value::from(warnings.clone()) != case["warnings"] {
                wrong.push(format!(
                    "{}\n  is     {is} {warnings:?}\n  should {} {}",
                    case["config"], case["is"], case["warnings"]
                ));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    fn rule_values(rule: &Rule) -> Value {
        match rule {
            Rule::BannedImport { name, from, source, message } => {
                serde_json::json!(["banned-import", name, from, source, message])
            }
            Rule::BannedCall { name, from, callee, message } => {
                serde_json::json!(["banned-call", name, from, callee, message])
            }
        }
    }
}
