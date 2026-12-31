//! Which files can name a package without an import, by their path alone.

use codemap_text::DENO_CONFIGS;

use crate::paths::{ends_with_one, folder_of, name_of};

const NO_CONFIG_ENDS: [&str; 8] =
    [".md", ".mdx", ".mdc", ".txt", ".lock", ".vue", ".svelte", ".astro"];
/// Written by a package manager, or for one.
const NO_CONFIG_NAMES: [&str; 5] = [
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".yarnrc.yml",
];

pub(super) fn is_config_file(path: &str, is_indexed: impl FnOnce(&str) -> bool) -> bool {
    let name = name_of(path);
    let lower = name.to_ascii_lowercase();
    if ends_with_one(&lower, &NO_CONFIG_ENDS) || NO_CONFIG_NAMES.contains(&lower.as_str()) {
        return false;
    }
    if ends_with_one(name, &[".css"]) {
        return true;
    }
    let folder = folder_of(path);
    folder == "."
        || DENO_CONFIGS.contains(&name)
        || is_script(path)
        || is_config_name(name)
        || folder.split('/').any(|part| part.starts_with('.'))
        || is_indexed(&format!("{folder}/package.json"))
}

pub(super) fn is_config_name(name: &str) -> bool {
    name.starts_with('.') || name.to_ascii_lowercase().contains("config")
}

pub(super) fn is_script(path: &str) -> bool {
    let name = name_of(path).to_ascii_lowercase();
    name.starts_with("dockerfile")
        || name == "makefile"
        || ends_with_one(&name, &[".sh"])
        || path.starts_with(".husky/")
        || path.contains("/.husky/")
}

/// A workflow of GitHub, or a compose file of Docker.
pub(super) fn is_yaml_with_scripts(path: &str) -> bool {
    let is_yaml = ends_with_one(path, &[".yml", ".yaml"]);
    let name = name_of(path);
    is_yaml
        && (path.starts_with(".github/")
            || name.strip_prefix("docker-").unwrap_or(name).starts_with("compose"))
}
