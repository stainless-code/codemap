//! A name can mean several files: by the conditions of a `package.json`, or by an
//! alias of the test runner. The index follows one of them, and a test may run
//! with another.

use std::path::Path;

use codemap_modules::paths::{folder_of, join, name_of};
use indexmap::IndexSet;
use rusqlite::Connection;

use super::GoneImporters;
use super::by_path::KnownFiles;
use super::configs::{Setting, settings_in};
use super::setups::{ALIASES, configs, package_around};
use crate::conditions::{Choice, choices_of};
use crate::sql::rows;

/// What isn't in `imports`, and has no index by its text.
const OTHERS: &str = "
    SELECT re_export_source, file_path FROM exports
      WHERE is_re_export = 1 AND re_export_source IS NOT NULL
    UNION SELECT source_text, file_path FROM dynamic_imports WHERE source_kind = 'literal'
    ORDER BY 1, 2";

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
    let known = KnownFiles::new(paths);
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

/// The files that one import text means. The same texts come one after the other.
struct Meant<'a> {
    choice: &'a Choice,
    known: &'a KnownFiles<'a>,
    source: String,
    files: Vec<String>,
}

impl Meant<'_> {
    fn add(&mut self, source: &str, importer: &str, found: &mut GoneImporters) {
        if self.source != source {
            source.clone_into(&mut self.source);
            let star = self.choice.star_of(source);
            let targets = star.into_iter().flat_map(|star| {
                self.choice.targets.keys().map(|target| target.replace('*', star))
            });
            self.files = targets.filter_map(|target| self.known.spelled(&target)).collect();
        }
        if !self.choice.is_open_to(source, importer) {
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
        let below = targets.iter().map(|path| (format!("{path}/*"), name.to_owned())).collect();
        let folder = String::new();
        Some([
            Choice { folder: folder.clone(), name: format!("{name}/*"), targets: below },
            Choice {
                folder,
                name: name.to_owned(),
                targets: targets.map(|path| (path, name.to_owned())).into_iter().collect(),
            },
        ])
    };
    aliases.filter_map(choice).flatten().collect()
}
