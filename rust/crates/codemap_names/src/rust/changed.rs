//! Which files have to be linked again after an edit in Rust.
//!
//! What a name means depends only on what the modules on its way have under each name
//! of the path. So this compares what the edited files offer before and after, name by
//! name, and asks for all files that say one of the names that differ.

use std::collections::BTreeSet;

use rusqlite::Connection;

use crate::sql::Columns;

/// What a file offers, or passes on, under each name.
type Facts = BTreeSet<(String, String)>;

/// Files of Rust before an update. After it, [`Self::reached`] knows who is concerned.
#[derive(Debug, Default)]
pub struct RustBefore {
    files: Vec<String>,
    facts: Facts,
}

/// The order of the modules, or who is one: then any name can mean something else.
const TREE: &str = "";

const SYMBOLS: &str = "
    SELECT s.name, s.scope_local_id,
           s.id || ' ' || s.kind || ' ' || s.is_exported || coalesce(' ' || s.value_type, '')
    FROM symbols s JOIN scopes o ON o.file_path = s.file_path AND o.local_id = s.scope_local_id
    WHERE s.file_path = ? AND o.kind IN ('module', 'namespace', 'class', 'interface')";

const SCOPES: &str = "
    SELECT coalesce(parent_local_id, 0), kind, coalesce(owner_symbol_name, '') FROM scopes
    WHERE file_path = ? ORDER BY local_id";

/// A `use` in a function counts like one of its module, which asks a few files too many.
const USES: &str = "
    SELECT local_name, source FROM import_specifiers WHERE file_path = ?";

const MODULE_LINES: &str = "SELECT source FROM imports WHERE file_path = ? AND kind = 'mod'";

/// With a trait, a type also has what the trait writes for all.
const BASES: &str = "
    SELECT h.child_name || ' ' || h.relation, h.base_simple_name FROM type_heritage h
    WHERE h.child_file_path = ?";

const MEMBERS_OF_TRAITS: &str = "
    WITH RECURSIVE traits(name) AS (
      SELECT value FROM json_each(?)
      UNION
      SELECT h.base_simple_name FROM traits t
      CROSS JOIN type_heritage h ON h.child_name = t.name AND h.child_kind = 'trait'
    )
    SELECT DISTINCT s.name FROM traits t
    CROSS JOIN symbols s ON s.parent_name = t.name AND s.kind IN ('method', 'const', 'type')";

const FILES_THAT_SAY: &str = r#"
    SELECT DISTINCT r.file_path FROM json_each(?) name
    CROSS JOIN "references" r ON r.name = name.value"#;

/// `use a::b as c`: whoever says `c` says `b`.
const OTHER_NAMES: &str = "
    SELECT DISTINCT s.local_name FROM json_each(?) name
    CROSS JOIN import_specifiers s ON s.imported_name = name.value
    WHERE s.local_name <> s.imported_name AND s.file_path GLOB '*.rs'";

const READERS: &str = "
    SELECT DISTINCT s.file_path FROM json_each(?) source
    CROSS JOIN call_sources s ON s.source_path = source.value";

impl RustBefore {
    /// `files` are those that come, go or change, of any language.
    pub fn read<'a>(
        db: &Connection,
        files: impl Iterator<Item = &'a str>,
    ) -> rusqlite::Result<Self> {
        let files: Vec<String> =
            files.filter(|path| codemap_crates::is_rust(path)).map(str::to_owned).collect();
        Ok(Self { facts: facts_of(db, &files)?, files })
    }

    /// Whether nothing of Rust has changed.
    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    /// The files to link again. Nothing stands for all. `relinked` have imports that lead
    /// elsewhere now.
    pub fn reached(
        self,
        db: &Connection,
        relinked: &[String],
    ) -> rusqlite::Result<Option<Vec<String>>> {
        let after = facts_of(db, &self.files)?;
        let mut names: BTreeSet<&str> =
            self.facts.symmetric_difference(&after).map(|(name, _)| &**name).collect();
        if names.contains(TREE) || names.contains("*") {
            return Ok(None);
        }
        let ask = |sql: &str, names: &BTreeSet<&str>| -> rusqlite::Result<Vec<String>> {
            let names = serde_json::json!(names).to_string();
            db.prepare_cached(sql)?.query_map([names], |row| row.get(0))?.collect()
        };
        let of_traits = ask(MEMBERS_OF_TRAITS, &names)?;
        names.extend(of_traits.iter().map(String::as_str));
        let mut all: BTreeSet<String> = names.into_iter().map(str::to_owned).collect();
        loop {
            let others = ask(OTHER_NAMES, &all.iter().map(String::as_str).collect())?;
            let before = all.len();
            all.extend(others);
            if all.len() == before {
                break;
            }
        }
        let mut files = ask(FILES_THAT_SAY, &all.iter().map(String::as_str).collect())?;
        // `open()?.save()` depends on what `open` gives, and a name on that way too.
        let asked: BTreeSet<&str> = files.iter().chain(&self.files).map(String::as_str).collect();
        files.extend(ask(READERS, &asked)?);
        files.extend(self.files);
        files.extend(relinked.iter().filter(|path| codemap_crates::is_rust(path)).cloned());
        files.sort_unstable();
        files.dedup();
        Ok(Some(files))
    }
}

fn facts_of(db: &Connection, files: &[String]) -> rusqlite::Result<Facts> {
    let mut facts = Facts::new();
    for file in files {
        // `inner::tests` for a module, `Store` for what a type has.
        let mut places: Vec<String> = Vec::new();
        let mut rows = db.prepare_cached(SCOPES)?;
        let mut rows = rows.query([file])?;
        while let Some(row) = rows.next()? {
            let parent: u32 = row.get(0)?;
            let around = places.get(parent as usize).map_or("", |place| place);
            places.push(match row.text(1)? {
                "module" => String::new(),
                kind => format!("{around}::{kind} {}", row.text(2)?),
            });
        }
        // It is there, whatever it has.
        if !places.is_empty() {
            facts.insert((TREE.to_owned(), file.clone()));
        }
        let mut add = |name: &str, fact: String| {
            facts.insert((name.to_owned(), format!("{file} {fact}")));
        };
        let mut rows = db.prepare_cached(SYMBOLS)?;
        let mut rows = rows.query([file])?;
        while let Some(row) = rows.next()? {
            let place = places.get(row.get::<_, u32>(1)? as usize).map_or("", |place| place);
            add(row.text(0)?, format!("{place} {}", row.text(2)?));
        }
        let mut rows = db.prepare_cached(USES)?;
        let mut rows = rows.query([file])?;
        while let Some(row) = rows.next()? {
            add(row.text(0)?, format!("use {}", row.text(1)?));
        }
        let mut rows = db.prepare_cached(MODULE_LINES)?;
        let mut rows = rows.query([file])?;
        while let Some(row) = rows.next()? {
            add(TREE, row.text(0)?.to_owned());
        }
        let mut rows = db.prepare_cached(BASES)?;
        let mut rows = rows.query([file])?;
        while let Some(row) = rows.next()? {
            add(row.text(1)?, format!("trait of {}", row.text(0)?));
        }
    }
    Ok(facts)
}
