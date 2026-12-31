//! What is different in Go: the files of a folder are one package, and a function can be
//! there once for each system. The compiler says nothing about a function that nobody
//! uses any more.

use std::fs;

use codemap_commits::ChangedFile;
use codemap_db::rusqlite::{self, Connection};
use codemap_impact::Place;
use codemap_text::has_go_ending;
use indexmap::{IndexMap, IndexSet};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::compare::{Change, Kind, Side};
use super::lost_uses::{LostUse, Users};
use crate::sql::{list, rows};

/// A declaration that is gone from one file, and is still in another one of its package.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct OtherVersion {
    pub name: String,
    pub file_path: String,
    pub still_in: Place,
}

/// A method that is gone, though its type had every method of this interface before.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct AskedMethod {
    pub name: String,
    pub file_path: String,
    pub interface: String,
    pub interface_in: Place,
}

/// What these files use, without themselves.
const USED: &str = r#"
    WITH user(path) AS MATERIALIZED (SELECT value FROM json_each(?)),
    used(id, path, line) AS (
      SELECT b.resolved_symbol_id, r.file_path, r.line_start
      FROM user CROSS JOIN "references" r ON r.file_path = user.path
      JOIN bindings b ON b.reference_id = r.id
      UNION
      SELECT c.callee_symbol_id, c.file_path, c.line_start
      FROM user CROSS JOIN calls c ON c.file_path = user.path
    )
    SELECT DISTINCT s.file_path, s.name, s.parent_name, used.path
    FROM used JOIN symbols s ON s.id = used.id JOIN files f ON f.path = s.file_path
    WHERE f.language = 'go' AND s.scope_local_id = 0
      AND s.kind IN ('function', 'method', 'const', 'var', 'type', 'struct', 'interface')
      AND NOT (used.path = s.file_path AND used.line BETWEEN s.line_start AND s.line_end)
    ORDER BY s.file_path, s.line_start, used.path"#;

/// All with this name in the package, one for each system.
const VERSIONS: &str = "
    SELECT s.id, s.file_path, s.line_start, s.kind, s.is_exported
    FROM symbols s JOIN files f ON f.path = s.file_path
    WHERE s.name = ?2 AND s.parent_name IS ?3 AND s.scope_local_id = 0 AND f.language = 'go'
      AND rtrim(s.file_path, replace(s.file_path, '/', '')) = ?1
    ORDER BY s.file_path, s.line_start";

const USERS: &str = r#"
    WITH wanted(id) AS MATERIALIZED (SELECT value FROM json_each(?)),
    used(id, path, line) AS (
      SELECT b.resolved_symbol_id, r.file_path, r.line_start
      FROM wanted CROSS JOIN bindings b ON b.resolved_symbol_id = wanted.id
      JOIN "references" r ON r.id = b.reference_id
      UNION
      SELECT c.callee_symbol_id, c.file_path, c.line_start
      FROM wanted CROSS JOIN calls c ON c.callee_symbol_id = wanted.id
    )
    SELECT DISTINCT used.path FROM used JOIN symbols s ON s.id = used.id
    WHERE NOT (used.path = s.file_path AND used.line BETWEEN s.line_start AND s.line_end)
    ORDER BY 1"#;

const ASKED_BY_AN_INTERFACE: &str = "
    SELECT 1 FROM symbols m JOIN symbols i ON i.file_path = m.file_path AND i.name = m.parent_name
    WHERE m.name = ? AND m.kind = 'method' AND i.kind = 'interface'";

/// Every method of the interfaces that ask for this name.
const INTERFACES: &str = "
    SELECT i.name, i.file_path, i.line_start, other.name
    FROM symbols m JOIN symbols i ON i.file_path = m.file_path AND i.name = m.parent_name
    JOIN symbols other ON other.file_path = i.file_path AND other.parent_name = i.name
    JOIN files f ON f.path = i.file_path
    WHERE m.name = ? AND m.kind = 'method' AND other.kind = 'method'
      AND i.kind = 'interface' AND i.scope_local_id = 0 AND f.language = 'go'
    ORDER BY i.file_path, i.line_start";

const METHODS: &str = "
    SELECT s.name FROM symbols s
    WHERE s.parent_name = ?2 AND s.kind = 'method'
      AND rtrim(s.file_path, replace(s.file_path, '/', '')) = ?1";

struct Version {
    id: i64,
    place: Place,
    kind: String,
    is_exported: bool,
}

/// With the slash at the end.
fn folder_of(path: &str) -> &str {
    path.rfind('/').map_or("", |slash| &path[..=slash])
}

fn versions(
    db: &Connection,
    folder: &str,
    name: &str,
    receiver: Option<&str>,
) -> rusqlite::Result<Vec<Version>> {
    rows(db, VERSIONS, (folder, name, receiver), |row| {
        Ok(Version {
            id: row.get(0)?,
            place: Place { file_path: row.get(1)?, line_start: row.get(2)? },
            kind: row.get(3)?,
            is_exported: row.get(4)?,
        })
    })
}

pub(crate) fn find_other_versions(
    now: &Side,
    changes: &[Change],
) -> rusqlite::Result<Vec<OtherVersion>> {
    let mut found = Vec::new();
    for change in changes.iter().filter(|change| change.kind == Kind::Removed) {
        let gone = change.declaration();
        if !has_go_ending(&gone.file_path) {
            continue;
        }
        let (receiver, name) = match gone.name.split_once('.') {
            Some((receiver, name)) => (Some(receiver), name),
            None => (None, &*gone.name),
        };
        // Each file can have its own.
        if receiver.is_none() && matches!(name, "init" | "_") {
            continue;
        }
        let versions = versions(now.db, folder_of(&gone.file_path), name, receiver)?;
        found.extend(versions.into_iter().next().map(|other| OtherVersion {
            name: gone.name.clone(),
            file_path: gone.file_path.clone(),
            still_in: other.place,
        }));
    }
    Ok(found)
}

/// The compiler says it only where a value of the type is used as the interface.
pub(crate) fn find_asked_methods(
    before: &Side,
    now: &Side,
    changes: &[Change],
) -> rusqlite::Result<Vec<AskedMethod>> {
    let mut found = Vec::new();
    for change in changes.iter().filter(|change| change.kind == Kind::Removed) {
        let gone = change.declaration();
        let Some((receiver, name)) = gone.name.split_once('.') else { continue };
        let folder = folder_of(&gone.file_path);
        if !has_go_ending(&gone.file_path)
            || versions(now.db, folder, receiver, None)?.is_empty()
            || !versions(now.db, folder, name, Some(receiver))?.is_empty()
        {
            continue;
        }
        let mut interfaces: IndexMap<(String, Place), Vec<String>> = IndexMap::new();
        for (interface, method) in rows(now.db, INTERFACES, [name], |row| {
            let place = Place { file_path: row.get(1)?, line_start: row.get(2)? };
            Ok(((row.get(0)?, place), row.get(3)?))
        })? {
            interfaces.entry(interface).or_default().push(method);
        }
        let had: Vec<String> = rows(before.db, METHODS, (folder, receiver), |row| row.get(0))?;
        found.extend(
            interfaces
                .into_iter()
                .filter(|(_, asked)| asked.iter().all(|method| had.contains(method)))
                .map(|((interface, interface_in), _)| AskedMethod {
                    name: gone.name.clone(),
                    file_path: gone.file_path.clone(),
                    interface,
                    interface_in,
                }),
        );
    }
    Ok(found)
}

/// Functions, types, constants and variables of a package that one of these files used,
/// and nobody uses now. An exported method can be one that an interface of somebody else
/// asks for, so it isn't among them.
pub(crate) fn find_lost_uses(
    before: &Side,
    now: &Side,
    files: &[ChangedFile],
) -> rusqlite::Result<Vec<LostUse>> {
    let old: Vec<&str> = files
        .iter()
        .filter_map(|file| file.before.as_deref())
        .filter(|path| has_go_ending(path))
        .collect();
    if old.is_empty() {
        return Ok(Vec::new());
    }
    let used: Vec<(String, String, Option<String>, String)> =
        rows(before.db, USED, [list(&old)], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })?;
    let mut seen = IndexSet::new();
    let mut found = Vec::new();
    for (file_path, name, receiver, _) in &used {
        let folder = folder_of(file_path);
        if !seen.insert((folder, name, receiver)) {
            continue;
        }
        let versions = versions(now.db, folder, name, receiver.as_deref())?;
        let Some(first) =
            versions.first().filter(|one| !now.test_files.contains(&one.place.file_path))
        else {
            continue;
        };
        if receiver.is_some()
            && (first.is_exported
                || now.db.prepare_cached(ASKED_BY_AN_INTERFACE)?.exists([name])?)
        {
            continue;
        }
        let ids: Vec<i64> = versions.iter().map(|one| one.id).collect();
        let users: Vec<String> = rows(now.db, USERS, [list(&ids)], |row| row.get(0))?;
        if users.iter().any(|path| !now.test_files.contains(path)) {
            continue;
        }
        let of_it = used.iter().filter(|(path, other, of, _)| {
            folder_of(path) == folder && other == name && of == receiver
        });
        let (test_files, files): (Vec<String>, Vec<String>) =
            of_it.map(|(.., user)| user.clone()).partition(|path| before.test_files.contains(path));
        // Nothing changed for a function that only tests used, and still do.
        if files.is_empty() && !users.is_empty() {
            continue;
        }
        let package = if first.is_exported { import_path(now, folder) } else { None };
        found.push(LostUse {
            kind: first.kind.clone(),
            name: Some(receiver.as_ref().map_or_else(|| name.clone(), |of| format!("{of}.{name}"))),
            file_path: first.place.file_path.clone(),
            line_start: Some(first.place.line_start),
            used_before: Users { files, test_files },
            test_files: users,
            possible_uses: Vec::new(),
            package_entries: package.into_iter().collect(),
            is_framework_entry: false,
        });
    }
    Ok(found)
}

/// How another module imports the package, if it can.
fn import_path(now: &Side, folder: &str) -> Option<String> {
    let folder = folder.trim_end_matches('/');
    if folder.split('/').any(|part| part == "internal") {
        return None;
    }
    let mut top = folder;
    loop {
        if let Ok(text) = fs::read_to_string(now.root.join(top).join("go.mod")) {
            let name =
                text.split('\n').find_map(|line| line.trim_ascii().strip_prefix("module "))?;
            let below = folder[top.len()..].trim_start_matches('/');
            let name = name.trim_ascii().trim_matches('"');
            return Some(if below.is_empty() {
                name.to_owned()
            } else {
                format!("{name}/{below}")
            });
        }
        if top.is_empty() {
            return None;
        }
        top = top.rfind('/').map_or("", |slash| &top[..slash]);
    }
}
