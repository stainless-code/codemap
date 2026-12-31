//! The part of `uncertain_uses` for Go: functions that run although no call in Go says so.

use std::collections::BTreeMap;

use codemap_db::rusqlite::{self, Connection};
use codemap_mentions::{GoMark, Marked, Problem, find_go_marks};
use codemap_project::{Config, git, paths};

const NAMED: &str = "
    INSERT OR IGNORE INTO temp.uncertain_uses
    SELECT file_path, name, 'possibly', ?3, ?4 FROM symbols
    WHERE file_path = ?1 AND name = ?2 AND kind IN ('function', 'method') AND scope_local_id = 0";

/// Another program loads the plugin and asks for them.
const OF_PLUGIN: &str = "
    INSERT OR IGNORE INTO temp.uncertain_uses
    SELECT file_path, name, 'unknown', 'called_from_outside', ?2 FROM symbols
    WHERE file_path = ?1 AND kind = 'function' AND scope_local_id = 0 AND is_exported = 1";

/// The lists leave them out, but `impact` asks for each.
const RUN_BY_GO: &str = "
    INSERT OR IGNORE INTO temp.uncertain_uses
    SELECT s.file_path, s.name, 'possibly',
      iif(s.name IN ('init', 'main'), 'runs_when_loaded', 'called_by_test_tool'), NULL
    FROM files f
    CROSS JOIN symbols s ON s.file_path = f.path AND s.kind = 'function' AND s.scope_local_id = 0
    WHERE f.language = 'go' AND (
      s.name IN ('init', 'main')
      OR f.path GLOB '*_test.go' AND (
        s.name GLOB 'Test*' OR s.name GLOB 'Benchmark*' OR s.name GLOB 'Fuzz*'
        OR s.name GLOB 'Example*')
    )";

const BEHIND_LINK: &str = "
    INSERT OR IGNORE INTO temp.uncertain_uses
    SELECT file_path, name, 'possibly', 'behind_link', ?2 FROM symbols
    WHERE file_path = ?1 AND kind = 'function' AND scope_local_id = 0";

/// The files of each folder.
type Folders = BTreeMap<String, Vec<String>>;

pub(super) fn add(
    db: &Connection,
    config: &Config,
    given: Option<&[String]>,
) -> Result<(), Problem> {
    let files: Vec<String> = db
        .prepare("SELECT path FROM files WHERE language = 'go'")?
        .query_map([], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    if files.is_empty() {
        return Ok(());
    }
    let mut folders = Folders::new();
    for file in &files {
        folders.entry(folder_of(file).to_owned()).or_default().push(file.clone());
    }
    let marks = find_go_marks(config, given)?;
    add_named(db, config, &folders, &marks)?;
    add_plugins(db, &marks)?;
    add_linked(db, config, &files)?;
    db.execute(RUN_BY_GO, [])?;
    Ok(())
}

fn add_named(
    db: &Connection,
    config: &Config,
    folders: &Folders,
    marks: &[GoMark],
) -> rusqlite::Result<()> {
    let mut insert = db.prepare(NAMED)?;
    let has_packages = marks.iter().any(|mark| matches!(mark.what, Marked::InPackage(..)));
    let modules = if has_packages { codemap_index::go_modules(config) } else { None };
    for mark in marks {
        let (folder, name) = match &mark.what {
            Marked::InFile(name) => {
                insert.execute([&mark.named_in, name, "called_by_other_code", &place(mark)])?;
                continue;
            }
            Marked::InFolder(name) => (Some(folder_of(&mark.named_in).to_owned()), name),
            Marked::InPackage(path, name) => {
                let modules = modules.as_ref();
                (modules.and_then(|modules| modules.folder_of(&mark.named_in, path)), name)
            }
            Marked::InPlugin(_) | Marked::PackageMain => continue,
        };
        for file in folder.and_then(|folder| folders.get(&folder)).into_iter().flatten() {
            insert.execute([file, name, "called_by_other_code", &place(mark)])?;
        }
    }
    Ok(())
}

/// Nobody can import a `package main`. Without a function `main`, it's a plugin.
fn add_plugins(db: &Connection, marks: &[GoMark]) -> rusqlite::Result<()> {
    let mut has_main = db.prepare(
        "SELECT 1 FROM symbols WHERE file_path = ? AND name = 'main' AND kind = 'function'
           AND scope_local_id = 0",
    )?;
    let mut programs: BTreeMap<&str, Vec<&GoMark>> = BTreeMap::new();
    for mark in marks.iter().filter(|mark| mark.what == Marked::PackageMain) {
        programs.entry(folder_of(&mark.named_in)).or_default().push(mark);
    }
    let mut insert_named = db.prepare(NAMED)?;
    let mut insert_all = db.prepare(OF_PLUGIN)?;
    for files in programs.values() {
        for mark in marks {
            let Marked::InPlugin(name) = &mark.what else { continue };
            for file in files {
                insert_named.execute([&file.named_in, name, "named_in_text", &place(mark)])?;
            }
        }
        let mut is_plugin = true;
        for file in files {
            is_plugin &= !has_main.exists([&file.named_in])?;
        }
        if is_plugin {
            for file in files {
                insert_all.execute([&file.named_in, &place(file)])?;
            }
        }
    }
    Ok(())
}

/// Go reads a file behind a symbolic link as a part of the package where the link is.
/// codemap skips links, so it doesn't see what such a file uses there, nor who uses it.
fn add_linked(db: &Connection, config: &Config, files: &[String]) -> rusqlite::Result<()> {
    let root = paths::canonical(&config.root);
    let mut insert = db.prepare(BEHIND_LINK)?;
    for link in git::list_links(&config.root) {
        let target = paths::canonical(&config.root.join(&link));
        let Some(target) = paths::below(&root, &target) else { continue };
        let brings_a_file = files.contains(&target);
        for file in files {
            let is_beside = brings_a_file && folder_of(file) == folder_of(&link);
            if is_beside || paths::is_below(&target, file) {
                insert.execute([file, &link])?;
            }
        }
    }
    Ok(())
}

fn place(mark: &GoMark) -> String {
    format!("{}:{}", mark.named_in, mark.line)
}

fn folder_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}
