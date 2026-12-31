//! A name can mean several files: by the conditions of a `package.json`, or by an
//! alias of the test runner. The index follows one of them, and a test may run
//! with another.

use codemap_modules::paths::{folder_of, join};
use indexmap::IndexSet;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::GoneImporters;
use super::by_path::KnownFiles;
use super::setups::{is_read, package_around};
use crate::conditions::{Choice, choices};
use crate::sql::rows;

/// What isn't in `imports`, and has no index by its text.
const OTHERS: &str = "
    SELECT re_export_source, file_path FROM exports
      WHERE is_re_export = 1 AND re_export_source IS NOT NULL
    UNION ALL
    SELECT source_text, file_path FROM dynamic_imports WHERE source_kind = 'literal'";

/// By each file that such a name can mean, those that import the name.
pub(super) fn find(
    db: &Connection,
    paths: &[String],
    known: &KnownFiles,
) -> rusqlite::Result<GoneImporters> {
    let mut found = GoneImporters::new();
    let mut choices = choices(db, |_| true)?;
    choices.extend(aliases(db, paths)?);
    if choices.is_empty() {
        return Ok(found);
    }
    let others = Others::read(db, &choices)?;
    let mut imports = db.prepare(
        "SELECT source, file_path FROM imports WHERE source BETWEEN ?1 AND ?2 ORDER BY 1, 2",
    )?;
    for choice in &choices {
        let mut meant = Meant { choice, known, source: String::new(), files: Vec::new() };
        for (source, file) in others.of(choice) {
            meant.add(source, file, &mut found);
        }
        let mut imports = imports.query(choice.range())?;
        while let Some(row) = imports.next()? {
            meant.add(row.get_ref(0)?.as_str()?, row.get_ref(1)?.as_str()?, &mut found);
        }
    }
    Ok(found)
}

/// What isn't in `imports`: each text with its file, by the first part of it.
struct Others(FxHashMap<String, Vec<(String, String)>>);

impl Others {
    /// Only what one of `choices` can mean.
    fn read(db: &Connection, choices: &[Choice]) -> rusqlite::Result<Self> {
        let first_parts: FxHashSet<&str> =
            choices.iter().map(|choice| first_part(&choice.name)).collect();
        let has_any = first_parts.iter().any(|part| part.contains('*'));
        let mut others = Self(FxHashMap::default());
        let mut found = db.prepare_cached(OTHERS)?;
        let mut found = found.query([])?;
        while let Some(row) = found.next()? {
            let source = row.get_ref(0)?.as_str()?;
            let first = first_part(source);
            if has_any || first_parts.contains(first) {
                let place = (source.to_owned(), row.get(1)?);
                others.0.entry(first.to_owned()).or_default().push(place);
            }
        }
        Ok(others)
    }

    fn of(&self, choice: &Choice) -> impl Iterator<Item = &(String, String)> {
        let first = first_part(&choice.name);
        let is_any = first.contains('*');
        let all = self.0.values().filter(move |_| is_any);
        all.chain(self.0.get(first).filter(|_| !is_any)).flatten()
    }
}

/// `@scope` of `@scope/name`
fn first_part(source: &str) -> &str {
    source.split('/').next().unwrap_or(source)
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
fn aliases(db: &Connection, paths: &[String]) -> rusqlite::Result<Vec<Choice>> {
    let sql = "SELECT file_path, name, target FROM file_loads WHERE kind = 'alias' ORDER BY id";
    let aliases: Vec<(String, String, String)> =
        rows(db, sql, [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    let choice = |(config, name, target): &(String, String, String)| {
        let path = target.trim_end_matches('/');
        let folders = [folder_of(config), package_around(config, paths)];
        let targets = folders.map(|folder| join(folder, path));
        let name = name.trim_end_matches('/');
        let below = targets.iter().map(|path| (format!("{path}/*"), name.to_owned())).collect();
        let folder = String::new();
        [
            Choice { folder: folder.clone(), name: format!("{name}/*"), targets: below },
            Choice {
                folder,
                name: name.to_owned(),
                targets: targets.into_iter().map(|path| (path, name.to_owned())).collect(),
            },
        ]
    };
    let of_runner = aliases.iter().filter(|(config, ..)| is_read(config, paths));
    Ok(of_runner.flat_map(choice).collect())
}
