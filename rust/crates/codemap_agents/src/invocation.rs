//! How a tool starts codemap in a project: with its package manager, in the
//! version that the project asks for.

use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use codemap_text::js;
use regex::Regex;
use serde_json::Value;

const PACKAGE: &str = "@stainless-code/codemap";
const PNP_FILES: [&str; 2] = [".pnp.cjs", ".pnp.js"];
/// With `installed`, the files that mark the top of a project.
const LOCKFILES: [&str; 6] = [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
];

/// In this order, the first one that is there names the package manager.
const LOCKS: [(&str, Manager); 12] = [
    ("aube-lock.yaml", AUBE),
    ("aube-workspace.yaml", AUBE),
    ("bun.lock", BUN),
    ("bun.lockb", BUN),
    ("deno.lock", DENO),
    ("nub.lock", NUB),
    ("upm.lock", UPM),
    ("pnpm-lock.yaml", PNPM),
    ("pnpm-workspace.yaml", PNPM),
    ("yarn.lock", YARN),
    ("package-lock.json", NPM),
    ("npm-shrinkwrap.json", NPM),
];

/// The start of the commands that run a package.
#[derive(Clone, Copy)]
struct Manager {
    installed: &'static [&'static str],
    from_registry: &'static [&'static str],
}

const NPM: Manager = Manager { installed: &["npx"], from_registry: &["npx"] };
const YARN: Manager = Manager { installed: &["yarn", "exec"], from_registry: &["npx"] };
const YARN_BERRY: Manager =
    Manager { installed: &["yarn", "exec"], from_registry: &["yarn", "dlx"] };
const PNPM: Manager = Manager { installed: &["pnpm", "exec"], from_registry: &["pnpm", "dlx"] };
const PNPM_RUSH: Manager =
    Manager { installed: &["rush-pnpm", "exec"], from_registry: &["rush-pnpm", "dlx"] };
const BUN: Manager = Manager { installed: &["bunx"], from_registry: &["bunx"] };
const DENO: Manager =
    Manager { installed: &["deno", "task", "--eval"], from_registry: &["deno", "x"] };
const NUB: Manager = Manager { installed: &["nub", "exec"], from_registry: &["nubx"] };
const AUBE: Manager = Manager { installed: &["aube", "exec"], from_registry: &["aube", "dlx"] };
const UPM: Manager = Manager { installed: &["upm", "exec"], from_registry: &["upx"] };

/// A version that is safe in a command, such as `^1.2.3`.
static VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^[~^]?(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){2}(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$",
    )
    .expect("a valid pattern")
});

/// The words of the command, without `mcp`.
pub(crate) fn find(root: &Path) -> Vec<String> {
    let codemap = Codemap::find(root);
    let is_js_project = codemap != Codemap::Unknown || root.join("package.json").exists();
    if !is_js_project {
        return vec!["codemap".to_owned()];
    }
    let manager = Manager::find(root);
    let (start, package) = match codemap {
        Codemap::Installed => (manager.installed, "codemap".to_owned()),
        Codemap::Declared(version) => (manager.from_registry, format!("{PACKAGE}@{version}")),
        Codemap::Unknown => (manager.from_registry, format!("{PACKAGE}@latest")),
    };
    start.iter().map(|word| (*word).to_owned()).chain([package]).collect()
}

/// What the project says about codemap.
#[derive(PartialEq, Eq)]
enum Codemap {
    Installed,
    Declared(String),
    Unknown,
}

impl Codemap {
    fn find(root: &Path) -> Self {
        let manifest = Path::new("node_modules").join(PACKAGE).join("package.json");
        if has_above(root, &[&manifest]).is_some() {
            return Self::Installed;
        }
        let declared = root
            .ancestors()
            .find_map(|folder| Some((folder, declared_version(&manifest_in(folder)?)?)));
        let Some((folder, version)) = declared else { return Self::Unknown };
        let has =
            |folder: &Path, names: &[&str]| names.iter().any(|name| folder.join(name).exists());
        let top =
            folder.ancestors().find(|folder| has(folder, &PNP_FILES) || has(folder, &LOCKFILES));
        if top.is_some_and(|top| has(top, &PNP_FILES)) {
            return Self::Installed;
        }
        let version = js::trim(&version);
        if VERSION.is_match(version) { Self::Declared(version.to_owned()) } else { Self::Unknown }
    }
}

fn has_above<'a>(folder: &'a Path, names: &[&Path]) -> Option<&'a Path> {
    folder.ancestors().find(|folder| names.iter().any(|name| folder.join(name).exists()))
}

fn manifest_in(folder: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(folder.join("package.json")).ok()?).ok()
}

fn declared_version(manifest: &Value) -> Option<String> {
    let groups = ["dependencies", "devDependencies", "optionalDependencies"];
    let version = groups.iter().find_map(|group| manifest.get(group)?.get(PACKAGE))?;
    Some(version.as_str().unwrap_or_default().to_owned())
}

impl Manager {
    fn find(root: &Path) -> Self {
        // The top folder of the disk isn't a project.
        for folder in root.ancestors().filter(|folder| folder.parent().is_some()) {
            let is_file = |name: &str| folder.join(name).is_file();
            if is_file("rush.json") {
                return PNPM_RUSH;
            }
            let named = || Self::named_in(&manifest_in(folder)?);
            let lock = LOCKS.iter().find(|(lock, _)| is_file(lock));
            if let Some(manager) = named().or_else(|| lock.map(|(_, manager)| *manager)) {
                return manager;
            }
        }
        NPM
    }

    fn named_in(manifest: &Value) -> Option<Self> {
        let field = manifest.get("packageManager").and_then(Value::as_str);
        let (name, version) = if let Some(field) = field {
            let mut words = field.strip_prefix('^').unwrap_or(field).split('@');
            (words.next()?, words.next())
        } else {
            let field = manifest.get("devEngines")?.get("packageManager")?;
            (field.get("name")?.as_str()?, field.get("version").and_then(Value::as_str))
        };
        let major = || {
            let digits =
                version?.split(|c: char| !c.is_ascii_digit()).find(|part| !part.is_empty());
            digits?.parse::<u32>().ok()
        };
        Some(match name {
            "npm" => NPM,
            "yarn" if major().is_some_and(|major| major > 1) => YARN_BERRY,
            "yarn" => YARN,
            "yarn@berry" => YARN_BERRY,
            "pnpm" | "pnpm@6" => PNPM,
            "pnpm-rush" => PNPM_RUSH,
            "bun" => BUN,
            "deno" => DENO,
            "nub" => NUB,
            "aube" => AUBE,
            "upm" => UPM,
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const INSTALLED: (&str, &str) = ("node_modules/@stainless-code/codemap/package.json", "{}");
    const NAMED: (&str, &str) = ("package.json", r#"{"name": "a"}"#);

    fn command_in(files: &[(&str, &str)], folder: &str) -> String {
        let root = tempfile::tempdir().unwrap();
        for (path, text) in files {
            let file = root.path().join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, text).unwrap();
        }
        find(&root.path().join(folder)).join(" ")
    }

    fn command(files: &[(&str, &str)]) -> String {
        command_in(files, "")
    }

    #[test]
    fn starts_the_installed_one_with_the_package_manager() {
        for (lock, expected) in [
            ("package-lock.json", "npx codemap"),
            ("pnpm-lock.yaml", "pnpm exec codemap"),
            ("yarn.lock", "yarn exec codemap"),
            ("bun.lock", "bunx codemap"),
            ("deno.lock", "deno task --eval codemap"),
            ("rush.json", "rush-pnpm exec codemap"),
        ] {
            assert_eq!(command(&[NAMED, INSTALLED, (lock, "")]), expected);
        }
    }

    #[test]
    fn gets_the_version_that_the_project_declares() {
        let declares = |version: &str| {
            format!(r#"{{"devDependencies": {{"@stainless-code/codemap": "{version}"}}}}"#)
        };
        let run = |version: &str| {
            command(&[("package.json", &declares(version)), ("package-lock.json", "")])
        };
        assert_eq!(run("^1.2.3"), "npx @stainless-code/codemap@^1.2.3");
        assert_eq!(run("1.0.0; rm -rf /"), "npx @stainless-code/codemap@latest");
        assert_eq!(run("workspace:*"), "npx @stainless-code/codemap@latest");
        // Plug'n'Play has no `node_modules`.
        let files = [("packages/a/package.json", &*declares("1.2.3")), (".pnp.cjs", "")];
        assert_eq!(command_in(&files, "packages/a"), "npx codemap");
    }

    #[test]
    fn the_field_in_package_json_counts_more_than_the_lockfile() {
        for (field, expected) in [
            (r#"{"packageManager": "yarn@4.0.0"}"#, "yarn dlx @stainless-code/codemap@latest"),
            (r#"{"packageManager": "yarn@1.22.0"}"#, "npx @stainless-code/codemap@latest"),
            (
                r#"{"packageManager": "pnpm@9.1.0+sha512.a"}"#,
                "pnpm dlx @stainless-code/codemap@latest",
            ),
            (r#"{"packageManager": "other@1"}"#, "bunx @stainless-code/codemap@latest"),
            (
                r#"{"devEngines": {"packageManager": {"name": "yarn", "version": "^3"}}}"#,
                "yarn dlx @stainless-code/codemap@latest",
            ),
        ] {
            assert_eq!(command(&[("package.json", field), ("bun.lock", "")]), expected, "{field}");
        }
    }

    #[test]
    fn starts_codemap_itself_outside_of_javascript() {
        assert_eq!(command(&[("main.py", "")]), "codemap");
        assert_eq!(command(&[NAMED]), "npx @stainless-code/codemap@latest");
    }
}
