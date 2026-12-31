//! What an import that leads nowhere may ask for: a file of the project that
//! has the path, or the package, that stands in it.

use codemap_modules::paths::folder_of;
use codemap_modules::{Modules, is_built_in, package_name};
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::aliases::{
    PACKAGE_NAME, all_files, declared_packages, imported_path, is_made_up, names_a_folder,
    path_behind_alias,
};
use crate::sql::rows;

/// Something that is perhaps used.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct AskedFor {
    pub path: String,
    /// An export of the file, or `*` for the file itself.
    pub name: String,
    /// `src/a.ts:3`, the import.
    pub seen_at: String,
}

struct Asked {
    file: String,
    source: String,
    line: u32,
    /// `*` for all names, and nothing for an import without one.
    name: Option<String>,
}

const ASKED: &str = "
    SELECT i.file_path, i.source, i.line_number, s.imported_name
    FROM imports i LEFT JOIN import_specifiers s ON s.import_id = i.id
    WHERE i.resolved_path IS NULL
      AND i.file_path NOT IN (SELECT path FROM other_language_files)
    UNION ALL
    SELECT file_path, re_export_source, line_start, COALESCE(re_export_imported_name, '*')
    FROM exports
    WHERE re_export_source IS NOT NULL AND re_export_resolved_path IS NULL
      AND file_path NOT IN (SELECT path FROM other_language_files)
    UNION ALL
    SELECT file_path, source_text, line_start, '*'
    FROM dynamic_imports
    WHERE source_kind = 'literal' AND source_text IS NOT NULL AND resolved_path IS NULL
      AND file_path NOT IN (SELECT path FROM other_language_files)";

/// Which files an import can mean.
enum Meant<'a> {
    /// Those with this path at the end.
    End(&'a str),
    /// Those in this folder, and with this path at the end if there is one.
    Package(&'a str, &'a str),
}

/// Sorted, with the first place for each name.
pub fn lost_imports(db: &Connection, modules: &Modules) -> rusqlite::Result<Vec<AskedFor>> {
    let asked = rows(db, ASKED, [], |row| {
        let (file, source, line, name) = (row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?);
        Ok(Asked { file, source, line, name })
    })?;
    if asked.is_empty() {
        return Ok(Vec::new());
    }
    let declared = declared_packages(db)?;
    let own: FxHashMap<String, String> = rows(
        db,
        "SELECT package_name, declared_in FROM package_entries
         WHERE kind = 'package' AND package_name IS NOT NULL",
        [],
        |row| Ok((row.get(0)?, folder_of(&row.get::<_, String>(1)?).to_owned())),
    )?
    .into_iter()
    .collect();
    let is_foreign = |source: &str| {
        is_made_up(source)
            || is_built_in(source)
            || PACKAGE_NAME.is_match(source)
                && declared.contains(package_name(source))
                && !own.contains_key(package_name(source))
    };
    let asked: Vec<Asked> = asked.into_iter().filter(|one| !is_foreign(&one.source)).collect();
    if asked.is_empty() {
        return Ok(Vec::new());
    }
    let files = all_files(db)?;
    let mut by_name: FxHashMap<&str, Vec<&str>> = FxHashMap::default();
    for file in &files {
        let path = imported_path(file);
        by_name.entry(path.rsplit('/').next().unwrap_or(path)).or_default().push(file);
    }
    let mut exports = db.prepare("SELECT name FROM exports WHERE file_path = ?")?;
    let mut offered: FxHashMap<&str, FxHashSet<String>> = FxHashMap::default();
    // Many files import the same path, and looking through all files takes time.
    let mut folders: FxHashMap<&str, bool> = FxHashMap::default();
    let mut found = Vec::new();
    for Asked { file, source, line, name } in &asked {
        let Some(name) = name else { continue };
        let mut names_a_folder =
            || *folders.entry(source).or_insert_with(|| names_a_folder(source, &files));
        let candidates: Vec<&str> = match meant_by(file, source, modules, &own, &mut names_a_folder)
        {
            None => continue,
            Some(Meant::End(end)) => {
                let last = end.rsplit('/').next().unwrap_or(end);
                let named = by_name.get(last).into_iter().flatten();
                named.copied().filter(|file| ends_with(imported_path(file), end)).collect()
            }
            // Nobody knows which of its files a whole package means.
            Some(Meant::Package(_, "")) if name == "*" => continue,
            Some(Meant::Package(folder, end)) => {
                let is_meant = |path: &&str| {
                    path.strip_prefix(folder).is_some_and(|rest| rest.starts_with('/'))
                        && (end.is_empty() || ends_with(imported_path(path), end))
                };
                files.iter().map(String::as_str).filter(is_meant).collect()
            }
        };
        for path in candidates {
            if !offered.contains_key(path) {
                let names = exports.query_map([path], |row| row.get(0))?;
                offered.insert(path, names.collect::<Result<_, _>>()?);
            }
            let taken: Vec<&String> =
                offered[path].iter().filter(|offered| name == "*" || *offered == name).collect();
            if taken.is_empty() {
                continue;
            }
            let seen_at = format!("{file}:{line}");
            let asked_for = |name: &str| AskedFor {
                path: path.to_owned(),
                name: name.to_owned(),
                seen_at: seen_at.clone(),
            };
            found.push(asked_for("*"));
            found.extend(taken.into_iter().filter(|name| *name != "*").map(|name| asked_for(name)));
        }
    }
    found.sort_unstable();
    found.dedup_by(|later, first| (&later.path, &later.name) == (&first.path, &first.name));
    Ok(found)
}

fn meant_by<'a>(
    file: &str,
    source: &'a str,
    modules: &Modules,
    own: &'a FxHashMap<String, String>,
    names_a_folder: &mut impl FnMut() -> bool,
) -> Option<Meant<'a>> {
    if source.starts_with('.') {
        let path = source.split('?').next().unwrap_or(source);
        let path = imported_path(path.trim_start_matches(['.', '/']));
        return (!path.is_empty()).then_some(Meant::End(path));
    }
    let path = path_behind_alias(source);
    if PACKAGE_NAME.is_match(source) {
        let package = package_name(source);
        if let Some(folder) = own.get(package) {
            let end = imported_path(source[package.len()..].trim_start_matches('/'));
            return (folder != ".").then_some(Meant::Package(folder, end));
        }
        // No `package.json` has such a package: `@site/src/components/Card`.
        let is_long = path.contains('/');
        if !is_long && !names_a_folder() && !modules.has_alias_into_project(file, source) {
            return None;
        }
    }
    (!path.is_empty()).then_some(Meant::End(path))
}

fn ends_with(path: &str, end: &str) -> bool {
    path.strip_suffix(end).is_some_and(|start| start.is_empty() || start.ends_with('/'))
}
