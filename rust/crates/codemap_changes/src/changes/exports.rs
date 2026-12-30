//! What packages and files offer, and who still asks for what is gone.

use std::cmp::Reverse;

use codemap_db::rusqlite::{self, Connection};
use codemap_impact::{ENTRY_NAME, OFFERS};
use codemap_text::js;
use indexmap::{IndexMap, IndexSet};
use rustc_hash::{FxHashMap, FxHashSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::sql::{list, rows};

/// The names that an entry of a package gained or lost.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct PackageNames {
    pub entry: String,
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

/// An export that is gone, although files that didn't change import it.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct RemovedExport {
    pub name: String,
    pub file_path: String,
    pub files_outside_change: Vec<String>,
}

type Offer = (String, String);

pub(crate) fn compare_package_names(
    before: &Connection,
    now: &Connection,
) -> rusqlite::Result<Vec<PackageNames>> {
    let old = read_package_names(before)?;
    let new = read_package_names(now)?;
    let mut entries: Vec<&String> = old.keys().chain(new.keys()).collect();
    entries.sort_unstable_by(|a, b| js::compare(a, b));
    entries.dedup();
    let nothing = FxHashSet::default();
    let mut names: Vec<PackageNames> = entries
        .into_iter()
        .map(|entry| {
            let before = old.get(entry).unwrap_or(&nothing);
            let after = new.get(entry).unwrap_or(&nothing);
            PackageNames {
                entry: entry.clone(),
                added: sorted(after.difference(before)),
                removed: sorted(before.difference(after)),
            }
        })
        .filter(|names| !(names.added.is_empty() && names.removed.is_empty()))
        .collect();
    names.sort_by_key(|names| Reverse((names.removed.len(), names.added.len())));
    Ok(names)
}

fn sorted<'a>(names: impl Iterator<Item = &'a String>) -> Vec<String> {
    let mut names: Vec<String> = names.cloned().collect();
    names.sort_unstable_by(|a, b| js::compare(a, b));
    names
}

fn read_package_names(db: &Connection) -> rusqlite::Result<FxHashMap<String, FxHashSet<String>>> {
    let sql = format!(
        "WITH entries AS MATERIALIZED (
           SELECT DISTINCT {ENTRY_NAME} AS entry, e.file_path
           FROM package_entries e
           WHERE e.kind = 'export' AND e.file_path IS NOT NULL AND e.package_name IS NOT NULL
         )
         SELECT entry, x.name FROM entries CROSS JOIN exports x USING (file_path)
         WHERE x.name != '*'
         UNION
         SELECT entry, r.from_name FROM entries
         CROSS JOIN re_export_chains r ON r.from_file = entries.file_path"
    );
    let mut names: FxHashMap<String, FxHashSet<String>> = FxHashMap::default();
    for (entry, name) in rows(db, &sql, [], |row| Ok((row.get(0)?, row.get(1)?)))? {
        names.entry(entry).or_default().insert(name);
    }
    Ok(names)
}

/// Which entries of packages export a declaration, by the ids of its symbols.
pub(crate) struct PackageEntries(FxHashMap<i64, Vec<String>>);

impl PackageEntries {
    pub(crate) fn read(db: &Connection, ids: &[i64]) -> rusqlite::Result<Self> {
        let sql = format!(
            "{OFFERS}
             SELECT DISTINCT o.id, {ENTRY_NAME} AS entry
             FROM offers o
             CROSS JOIN package_entries e ON e.file_path = o.file_path
             WHERE e.kind = 'export' AND e.package_name IS NOT NULL
             ORDER BY entry"
        );
        let mut entries: FxHashMap<i64, Vec<String>> = FxHashMap::default();
        for (id, entry) in rows(db, &sql, [list(ids)], |row| Ok((row.get(0)?, row.get(1)?)))? {
            entries.entry(id).or_default().push(entry);
        }
        Ok(Self(entries))
    }

    pub(crate) fn of(&self, ids: &[i64]) -> Vec<String> {
        let entries: IndexSet<&String> =
            ids.iter().filter_map(|id| self.0.get(id)).flatten().collect();
        entries.into_iter().cloned().collect()
    }
}

struct NamedImport {
    importer: String,
    source: String,
    name: String,
    file_path: Option<String>,
}

const NAMED_IMPORTS: &str = include_str!("named_imports.sql");

fn read_named_imports(
    db: &Connection,
    sql: &str,
    params: impl rusqlite::Params,
) -> rusqlite::Result<Vec<NamedImport>> {
    rows(db, sql, params, |row| {
        Ok(NamedImport {
            importer: row.get("importer")?,
            source: row.get("source")?,
            name: row.get("name")?,
            file_path: row.get("file_path")?,
        })
    })
}

fn read_offers<'a>(
    db: &Connection,
    paths: impl Iterator<Item = &'a String>,
) -> rusqlite::Result<FxHashSet<Offer>> {
    let paths: IndexSet<&String> = paths.collect();
    let offers = rows(
        db,
        "WITH wanted(path) AS (SELECT value FROM json_each(?))
         SELECT x.file_path, x.name
         FROM wanted CROSS JOIN exports x ON x.file_path = wanted.path
         UNION
         SELECT r.from_file, r.from_name
         FROM wanted CROSS JOIN re_export_chains r ON r.from_file = wanted.path",
        [list(paths)],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(offers.into_iter().collect())
}

pub(crate) fn find_removed_exports_in_use(
    before: &Connection,
    now: &Connection,
    changed: &IndexSet<String>,
) -> rusqlite::Result<Vec<RemovedExport>> {
    let barrels: Vec<String> = rows(
        before,
        "SELECT DISTINCT r.from_file
         FROM json_each(?) changed
         CROSS JOIN re_export_chains r ON r.to_file = changed.value",
        [list(changed)],
        |row| row.get(0),
    )?;
    let offered_before = read_offers(before, changed.iter().chain(&barrels))?;
    let offered_now = read_offers(now, barrels.iter())?;
    let mut with_loss: FxHashSet<&String> = changed.iter().collect();
    with_loss.extend(offered_before.difference(&offered_now).map(|(path, _)| path));

    let sql = format!(
        "WITH changed(path) AS (SELECT value FROM json_each(?))
         SELECT * FROM ({NAMED_IMPORTS})
         WHERE file_path IN (SELECT value FROM json_each(?))
           AND importer NOT IN (SELECT path FROM changed)
         ORDER BY file_path, name, importer"
    );
    let mut imports = read_named_imports(before, &sql, [list(changed), list(with_loss)])?;
    let offer_of =
        |import: &NamedImport| (import.file_path.clone().unwrap_or_default(), import.name.clone());
    imports.retain(|import| offered_before.contains(&offer_of(import)));
    if imports.is_empty() {
        return Ok(Vec::new());
    }

    let importers: IndexSet<&String> = imports.iter().map(|import| &import.importer).collect();
    let sql = format!(
        "SELECT * FROM ({NAMED_IMPORTS}) WHERE importer IN (SELECT value FROM json_each(?))"
    );
    let current: FxHashMap<(String, String, String), Option<String>> =
        read_named_imports(now, &sql, [list(importers)])?
            .into_iter()
            .map(|NamedImport { importer, source, name, file_path }| {
                ((importer, source, name), file_path)
            })
            .collect();
    let offered = read_offers(now, current.values().flatten())?;
    let mut removed: IndexMap<Offer, RemovedExport> = IndexMap::new();
    for import in &imports {
        let key = (import.importer.clone(), import.source.clone(), import.name.clone());
        let leads_to = current.get(&key).cloned().flatten();
        if leads_to.is_some_and(|path| offered.contains(&(path, import.name.clone()))) {
            continue;
        }
        let offer = offer_of(import);
        let known = removed.entry(offer.clone()).or_insert_with(|| {
            let (file_path, name) = offer;
            RemovedExport { name, file_path, files_outside_change: Vec::new() }
        });
        if !known.files_outside_change.contains(&import.importer) {
            known.files_outside_change.push(import.importer.clone());
        }
    }
    Ok(removed.into_values().collect())
}

/// Of these symbols, those that are exported under one of these names.
pub(crate) fn find_declarations_of(
    db: &Connection,
    ids: &[i64],
    exports: &[RemovedExport],
) -> rusqlite::Result<FxHashSet<i64>> {
    let wanted: FxHashSet<(&str, &str)> =
        exports.iter().map(|export| (&*export.file_path, &*export.name)).collect();
    let sql = format!("{OFFERS} SELECT id, name, file_path FROM offers");
    let offers: Vec<(i64, String, String)> =
        rows(db, &sql, [list(ids)], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    let is_wanted = |(_, name, path): &(i64, String, String)| wanted.contains(&(path, name));
    Ok(offers.into_iter().filter(is_wanted).map(|(id, ..)| id).collect())
}
