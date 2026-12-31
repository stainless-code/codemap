//! TypeScript drops an import or a re-export that brings only types, also
//! without the word `type`: <https://www.typescriptlang.org/tsconfig/#verbatimModuleSyntax>

use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::export_graph::ExportGraph;
use crate::paths::ends_with_one;

const TYPESCRIPT: [&str; 6] = [".ts", ".tsx", ".mts", ".mtsx", ".cts", ".ctsx"];

/// From one file to another.
pub type Link = (String, String);

/// The exports that [`loading_links`] needs for `links`: only TypeScript drops an
/// import because of what it brings.
pub(crate) fn exports_behind(
    db: &Connection,
    links: &FxHashSet<Link>,
) -> rusqlite::Result<ExportGraph> {
    let of_typescript = links.iter().filter(|(importer, _)| ends_with_one(importer, &TYPESCRIPT));
    ExportGraph::load_behind(db, of_typescript.map(|(_, target)| target.clone()).collect())
}

/// Those of `links` that are still there when the program runs.
pub(crate) fn loading_links(
    db: &Connection,
    exports: &ExportGraph,
    links: &FxHashSet<Link>,
    reads_uses: bool,
    keeps_type_imports: impl Fn(&str) -> bool,
) -> rusqlite::Result<FxHashSet<Link>> {
    let mut loading = FxHashSet::default();
    // A declaration, and the links that bring it.
    let mut brought: Vec<((String, String), Link)> = Vec::new();
    let mut only_types = Vec::new();
    for Brought { link, name, is_only_in_types } in
        brought_names(db, links.iter().map(|(from, _)| from.as_str()), reads_uses)?
    {
        if !links.contains(&link) || loading.contains(&link) {
            continue;
        }
        let is_typescript = ends_with_one(&link.0, &TYPESCRIPT);
        if is_typescript && is_only_in_types {
            only_types.push(link);
            continue;
        }
        let origin = name
            .filter(|_| is_typescript)
            .and_then(|name| exports.find_origin(&link.1, &name))
            .filter(|origin| !origin.is_truncated);
        match origin {
            Some(origin) => {
                let place = (exports.text(origin.file), exports.text(origin.name));
                brought.push(((place.0.to_owned(), place.1.to_owned()), link));
            }
            None => {
                loading.insert(link);
            }
        }
    }
    let types = types_in(db, brought.iter().map(|((file, _), _)| file.as_str()))?;
    for (declaration, link) in brought {
        if types.contains(&declaration) {
            only_types.push(link);
        } else {
            loading.insert(link);
        }
    }
    let mut keeping: FxHashMap<String, bool> = FxHashMap::default();
    for link in only_types {
        let is_kept =
            *keeping.entry(link.0.clone()).or_insert_with_key(|file| keeps_type_imports(file));
        if is_kept {
            loading.insert(link);
        }
    }
    Ok(loading)
}

/// The links that only run when somebody calls something: `import()`, and an import
/// in a function in Python.
pub(crate) fn lazy_links<'a>(
    db: &Connection,
    importers: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<FxHashSet<Link>> {
    db.prepare(
        "WITH importer(path) AS MATERIALIZED (SELECT DISTINCT value FROM json_each(?))
         SELECT d.file_path, d.resolved_path
         FROM importer CROSS JOIN dynamic_imports d ON d.file_path = importer.path
         WHERE d.source_kind <> 'type' AND d.resolved_path IS NOT NULL
         UNION
         SELECT i.file_path, i.resolved_path
         FROM importer CROSS JOIN imports i ON i.file_path = importer.path
         WHERE i.kind = 'lazy' AND i.is_type_only = 0 AND i.resolved_path IS NOT NULL",
    )?
    .query_map([json_list(importers)], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// The links that stand in the code. Others come from a rule, such as `menu.ios.ts` for
/// `./menu` in React Native, and nothing says what they bring.
pub(crate) fn stated_links<'a>(
    db: &Connection,
    importers: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<FxHashSet<Link>> {
    db.prepare(
        "WITH importer(path) AS MATERIALIZED (SELECT DISTINCT value FROM json_each(?))
         SELECT i.file_path, i.resolved_path
         FROM importer CROSS JOIN imports i ON i.file_path = importer.path
         WHERE i.resolved_path IS NOT NULL
         UNION
         SELECT e.file_path, e.re_export_resolved_path
         FROM importer CROSS JOIN exports e ON e.file_path = importer.path
         WHERE e.re_export_resolved_path IS NOT NULL
         UNION
         SELECT d.file_path, d.resolved_path
         FROM importer CROSS JOIN dynamic_imports d ON d.file_path = importer.path
         WHERE d.resolved_path IS NOT NULL",
    )?
    .query_map([json_list(importers)], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

pub(crate) fn decorated_files(db: &Connection) -> rusqlite::Result<FxHashSet<String>> {
    db.prepare("SELECT DISTINCT file_path FROM decorators")?
        .query_map([], |row| row.get(0))?
        .collect()
}

/// `export { T } from "./t"`, also in two steps: a tool that sees one file at a time
/// can't know that `T` is a type, so it leaves the link in.
pub(crate) fn passed_on_links<'a>(
    db: &Connection,
    importers: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<FxHashSet<Link>> {
    db.prepare(
        "WITH importer(path) AS MATERIALIZED (SELECT DISTINCT value FROM json_each(?))
         SELECT e.file_path, e.re_export_resolved_path
         FROM importer CROSS JOIN exports e ON e.file_path = importer.path
         WHERE e.is_re_export = 1 AND e.is_type_only = 0
           AND e.re_export_resolved_path IS NOT NULL
         UNION
         SELECT i.file_path, i.resolved_path
         FROM importer CROSS JOIN exports e ON e.file_path = importer.path
         JOIN import_specifiers s ON s.file_path = e.file_path
           AND s.local_name = ifnull(e.re_export_imported_name, e.name)
         JOIN imports i ON i.id = s.import_id
         WHERE e.is_re_export = 0 AND e.is_type_only = 0 AND i.is_type_only = 0
           AND s.is_type_only = 0 AND i.resolved_path IS NOT NULL",
    )?
    .query_map([json_list(importers)], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

/// What an import or a re-export brings.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Brought {
    pub(crate) link: Link,
    /// Nothing for the whole module.
    pub(crate) name: Option<String>,
    /// `import { api } from "./api"; type Api = typeof api;`
    pub(crate) is_only_in_types: bool,
}

const ONLY_IN_TYPES: &str = r#"
    EXISTS (
      SELECT 1 FROM "references" r
      WHERE r.name = s.local_name AND r.file_path = s.file_path
        AND r.kind = 'value' AND r.is_qualifier = 1
    ) AND NOT EXISTS (
      SELECT 1 FROM "references" r
      WHERE r.name = s.local_name AND r.file_path = s.file_path
        AND r.kind IN ('value', 'jsx') AND r.is_qualifier = 0
        AND NOT (r.line_start = s.line
          AND r.column_start BETWEEN s.column_start AND s.column_end)
    )"#;

/// A name can come twice. Without `reads_uses`, no name is known to be only in types.
pub(crate) fn brought_names<'a>(
    db: &Connection,
    importers: impl Iterator<Item = &'a str>,
    reads_uses: bool,
) -> rusqlite::Result<Vec<Brought>> {
    db.prepare(&format!(
        "WITH importer(path) AS MATERIALIZED (SELECT DISTINCT value FROM json_each(?))
         SELECT i.file_path, i.resolved_path,
                CASE s.kind WHEN 'named' THEN s.imported_name END,
                {only_in_types}
         FROM importer CROSS JOIN imports i ON i.file_path = importer.path
         LEFT JOIN import_specifiers s ON s.import_id = i.id
         WHERE i.is_type_only = 0 AND i.kind <> 'lazy' AND i.resolved_path IS NOT NULL
           AND s.is_type_only IS NOT 1
         UNION ALL
         SELECT e.file_path, e.re_export_resolved_path, e.re_export_imported_name, 0
         FROM importer CROSS JOIN exports e ON e.file_path = importer.path
         WHERE e.is_re_export = 1 AND e.is_type_only = 0
           AND e.re_export_resolved_path IS NOT NULL",
        only_in_types = if reads_uses { ONLY_IN_TYPES } else { "0" }
    ))?
    .query_map([json_list(importers)], |row| {
        let link = (row.get(0)?, row.get(1)?);
        Ok(Brought { link, name: row.get(2)?, is_only_in_types: row.get(3)? })
    })?
    .collect()
}

/// The names in these files that are a type and nothing else.
fn types_in<'a>(
    db: &Connection,
    files: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<FxHashSet<(String, String)>> {
    db.prepare(
        "WITH declaring(path) AS MATERIALIZED (SELECT DISTINCT value FROM json_each(?))
         SELECT s.file_path, s.name
         FROM declaring CROSS JOIN symbols s ON s.file_path = declaring.path
         WHERE s.scope_local_id = 0
         GROUP BY s.file_path, s.name
         HAVING min(s.kind IN ('interface', 'type')) = 1",
    )?
    .query_map([json_list(files)], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}

fn json_list<'a>(texts: impl Iterator<Item = &'a str>) -> String {
    serde_json::Value::from_iter(texts).to_string()
}
