//! A `package.json` can give one name several files: `development` and
//! `default`, or `browser` and `node`. The index follows one of them, and a test
//! may run with another.

use std::path::Path;

use codemap_modules::paths::{folder_of, join, name_of};
use codemap_project::paths::is_below;
use indexmap::IndexSet;
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use serde_json::Value;

use super::GoneImporters;
use super::by_path::spelled;
use super::configs::{Setting, settings_in};
use super::setups::{ALIASES, configs, package_around};
use crate::sql::rows;

const NAMED: &str = "
    SELECT file_path, source FROM imports
    UNION SELECT file_path, re_export_source FROM exports WHERE re_export_source IS NOT NULL
    UNION SELECT file_path, source_text FROM dynamic_imports WHERE source_kind = 'literal'";

/// A name for several files.
struct Choice {
    /// Only files below it can use a name with `#`.
    folder: String,
    name: String,
    targets: IndexSet<String>,
}

/// By each file that such a name can mean, those that import the name.
pub(super) fn find(
    db: &Connection,
    root: &Path,
    paths: &[String],
) -> rusqlite::Result<GoneImporters> {
    let mut found = GoneImporters::new();
    let manifests = paths.iter().filter(|path| name_of(path) == "package.json");
    let mut choices: Vec<Choice> = manifests.flat_map(|path| choices_of(root, path)).collect();
    let configs = configs(paths).filter(|path| name_of(path) != "package.json");
    choices.extend(configs.flat_map(|path| aliases_of(root, path, package_around(path, paths))));
    if choices.is_empty() {
        return Ok(found);
    }
    let known: FxHashSet<&str> = paths.iter().map(String::as_str).collect();
    let imports: Vec<(String, String)> = rows(db, NAMED, [], |row| Ok((row.get(0)?, row.get(1)?)))?;
    for (file, source) in imports {
        for choice in &choices {
            if source.starts_with('#') && !is_below(&choice.folder, &file) {
                continue;
            }
            let Some(star) = fits(&choice.name, &source) else { continue };
            let targets = choice.targets.iter().map(|target| target.replace('*', star));
            for target in targets.filter_map(|target| spelled(&target, &known)) {
                found.entry(target).or_default().insert(file.clone());
            }
        }
    }
    Ok(found)
}

/// The aliases of a test runner. What the tsconfig says about them, the index
/// knows.
fn aliases_of(root: &Path, config: &str, package: &str) -> Vec<Choice> {
    let text = codemap_disk::read(&root.join(config)).unwrap_or_default();
    let text = String::from_utf8_lossy(&text);
    let settings = settings_in(&text);
    let aliases = settings.iter().filter(|one| one.is_below(&ALIASES[..1]));
    let choice = |alias: &Setting| {
        let name = alias.keys.last().filter(|name| !name.is_empty())?;
        if !alias.text.contains('/') {
            return None;
        }
        let path = alias.text.trim_end_matches('/');
        let targets = [folder_of(config), package].map(|folder| join(folder, path));
        let name = name.trim_end_matches('/');
        let below = targets.iter().map(|path| format!("{path}/*")).collect();
        let folder = String::new();
        Some([
            Choice { folder: folder.clone(), name: format!("{name}/*"), targets: below },
            Choice { folder, name: name.to_owned(), targets: targets.into_iter().collect() },
        ])
    };
    aliases.filter_map(choice).flatten().collect()
}

fn choices_of(root: &Path, manifest: &str) -> Vec<Choice> {
    let text = codemap_disk::read(&root.join(manifest)).unwrap_or_default();
    let text = String::from_utf8_lossy(&text);
    if !text.contains("\"imports\"") && !text.contains("\"exports\"") {
        return Vec::new();
    }
    let Ok(fields) = serde_json::from_str::<Value>(&text) else { return Vec::new() };
    let folder = folder_of(manifest);
    let package = fields["name"].as_str();
    let mut choices = Vec::new();
    let mut add = |name: String, value: &Value| {
        let mut targets = IndexSet::new();
        add_targets(value, folder, &mut targets);
        if targets.len() > 1 {
            let folder = if folder == "." { "" } else { folder };
            choices.push(Choice { folder: folder.to_owned(), name, targets });
        }
    };
    for (name, value) in fields["imports"].as_object().into_iter().flatten() {
        add(name.clone(), value);
    }
    if let Some(package) = package {
        match &fields["exports"] {
            Value::Object(exports) if exports.keys().any(|key| key.starts_with('.')) => {
                for (path, value) in exports {
                    add(format!("{package}{}", path.trim_start_matches('.')), value);
                }
            }
            all => add(package.to_owned(), all),
        }
    }
    choices
}

fn add_targets(value: &Value, folder: &str, targets: &mut IndexSet<String>) {
    match value {
        Value::String(path) if path.starts_with("./") => {
            targets.insert(join(folder, path));
        }
        Value::Array(values) => {
            for value in values {
                add_targets(value, folder, targets);
            }
        }
        Value::Object(conditions) => {
            for value in conditions.values() {
                add_targets(value, folder, targets);
            }
        }
        _ => {}
    }
}

/// What the `*` of the name stands for, if the import means this name.
fn fits<'a>(name: &str, source: &'a str) -> Option<&'a str> {
    match name.split_once('*') {
        None => (name == source).then_some(""),
        Some((start, end)) => source.strip_prefix(start)?.strip_suffix(end),
    }
}
