//! A `package.json` can give one name several files: `development` and
//! `default`, or `browser` and `node`. The index follows one of them, and a test
//! may run with another.

use std::path::Path;

use codemap_modules::paths::{folder_of, join, name_of};
use codemap_project::paths::is_below;
use indexmap::IndexSet;
use rusqlite::Connection;
use serde_json::Value;

use super::GoneImporters;
use super::by_path::Known;
use super::configs::{Setting, settings_in};
use super::setups::{ALIASES, configs, package_around};
use crate::sql::rows;

/// What isn't in `imports`, and has no index by its text.
const OTHERS: &str = "
    SELECT re_export_source, file_path FROM exports
      WHERE is_re_export = 1 AND re_export_source IS NOT NULL
    UNION SELECT source_text, file_path FROM dynamic_imports WHERE source_kind = 'literal'
    ORDER BY 1, 2";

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
    let configs: Vec<&String> = configs(paths).collect();
    let choices: Vec<Vec<Choice>> = codemap_disk::map(&configs, |path| {
        if name_of(path) == "package.json" {
            choices_of(root, path)
        } else {
            aliases_of(root, path, package_around(path, paths))
        }
    });
    let choices: Vec<Choice> = choices.into_iter().flatten().collect();
    if choices.is_empty() {
        return Ok(found);
    }
    let known = Known::new(paths);
    let others: Vec<(String, String)> = rows(db, OTHERS, [], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let mut imports = db.prepare(
        "SELECT source, file_path FROM imports WHERE source BETWEEN ?1 AND ?2 ORDER BY 1, 2",
    )?;
    for choice in &choices {
        let mut meant = Meant { choice, known: &known, source: String::new(), files: Vec::new() };
        for (source, file) in &others {
            meant.add(source, file, &mut found);
        }
        let mut imports = imports.query(choice.range())?;
        while let Some(row) = imports.next()? {
            meant.add(row.get_ref(0)?.as_str()?, row.get_ref(1)?.as_str()?, &mut found);
        }
    }
    Ok(found)
}

impl Choice {
    /// The first and the last text that can be this name.
    fn range(&self) -> (&str, String) {
        match self.name.split_once('*') {
            Some((start, _)) => (start, format!("{start}\u{10ffff}")),
            None => (&self.name, self.name.clone()),
        }
    }
}

/// The files that one import text means. The same texts come one after the other.
struct Meant<'a> {
    choice: &'a Choice,
    known: &'a Known<'a>,
    source: String,
    files: Vec<String>,
}

impl Meant<'_> {
    fn add(&mut self, source: &str, importer: &str, found: &mut GoneImporters) {
        if self.source != source {
            source.clone_into(&mut self.source);
            let star = fits(&self.choice.name, source);
            let targets = star.into_iter().flat_map(|star| {
                self.choice.targets.iter().map(|target| target.replace('*', star))
            });
            self.files = targets.filter_map(|target| self.known.spelled(&target)).collect();
        }
        if source.starts_with('#') && !is_below(&self.choice.folder, importer) {
            return;
        }
        for file in &self.files {
            if let Some(importers) = found.get_mut(file) {
                importers.insert(importer.to_owned());
            } else {
                found.insert(file.clone(), IndexSet::from([importer.to_owned()]));
            }
        }
    }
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
