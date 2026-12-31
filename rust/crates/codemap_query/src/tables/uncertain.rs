//! `uncertain_uses`: things that no code uses, but that something else may use. In
//! Python a decorator, a framework, a test tool or a text, in TypeScript and
//! JavaScript an import that leads nowhere.

use std::sync::LazyLock;

use codemap_db::rusqlite::{self, Connection};
use codemap_db::{UNCERTAIN_USES, has_query_table};
use codemap_impact::{AskedFor, lost_imports, uses_under_conditions};
use codemap_mentions::{
    LookedFor, Problem, ScriptName, Way, find_configs, find_looked_for, find_name_mentions,
    find_script_names, find_word_mentions,
};
use codemap_modules::{PythonModules, comes_with_python};
use codemap_project::Config;
use codemap_text::PLAIN_DECORATORS;
use regex::Regex;

const MENTIONS: &str =
    "CREATE TEMP TABLE name_mentions (path, name, named_in, line_start, is_note)";
/// Files that something may load, whatever they are called in: one row for each.
const FILES: &str = "
    DROP TABLE IF EXISTS temp.uncertain_files;
    CREATE TEMP TABLE uncertain_files (path PRIMARY KEY, used, why, seen_at)";
/// Says to the next query that they are there.
const HAS_SCRIPT_NAMES: &str = "CREATE TEMP TABLE has_script_names (is_filled)";
const MODULES: &str = "
    DROP TABLE IF EXISTS temp.installed_modules;
    CREATE TEMP TABLE installed_modules (path);
    DROP TABLE IF EXISTS temp.outside_modules;
    CREATE TEMP TABLE outside_modules (source PRIMARY KEY);
    DROP TABLE IF EXISTS temp.computed_names;
    CREATE TEMP TABLE computed_names (pattern, file_path, line_start);
    DROP TABLE IF EXISTS temp.plain_decorators;
    CREATE TEMP TABLE plain_decorators (name);
    DROP TABLE IF EXISTS temp.word_mentions;
    CREATE TEMP TABLE word_mentions (path, name, named_in, line_start, is_member)";

pub(super) fn fill(
    db: &Connection,
    config: &Config,
    files: Option<&[String]>,
) -> Result<(), Problem> {
    db.execute_batch(UNCERTAIN_USES)?;
    db.execute_batch(FILES)?;
    db.execute_batch(include_str!("loaded_files.sql"))?;
    add_looked_for(db, config)?;
    add_configs(db, config)?;
    db.execute_batch(include_str!("uncertain_files.sql"))?;
    add_asked_for(db, "other_condition", uses_under_conditions(db, &config.root)?)?;
    add_asked_for(db, "import_leads_nowhere", lost_imports(db, &codemap_index::modules(config))?)?;
    if !config.previews.python {
        return Ok(());
    }
    db.execute_batch(MODULES)?;
    if let Some(modules) = codemap_index::python_modules(config) {
        add_name_mentions(db, config, &modules, files)?;
        add_modules(db, &modules)?;
        let mut insert = db.prepare("INSERT INTO temp.word_mentions VALUES (?, ?, ?, ?, ?)")?;
        for mention in find_word_mentions(db, config)? {
            let place = (mention.named_in, mention.line);
            insert.execute((mention.path, mention.name, place.0, place.1, mention.is_member))?;
        }
    }
    let mut insert = db.prepare("INSERT INTO temp.plain_decorators VALUES (?)")?;
    for name in PLAIN_DECORATORS {
        insert.execute([name])?;
    }
    db.execute_batch(include_str!("uncertain.sql"))?;
    Ok(())
}

fn add_looked_for(db: &Connection, config: &Config) -> Result<(), Problem> {
    let mut insert = db.prepare(
        "INSERT OR IGNORE INTO temp.uncertain_files
         VALUES (?, 'possibly', 'loaded_by_computed_name', ?)",
    )?;
    for LookedFor { path, seen_at } in find_looked_for(db, config)? {
        insert.execute((path, seen_at))?;
    }
    Ok(())
}

fn add_configs(db: &Connection, config: &Config) -> Result<(), Problem> {
    let mut insert = db.prepare(
        "INSERT OR IGNORE INTO temp.uncertain_files
         VALUES (?, 'possibly', 'looks_like_config', NULL)",
    )?;
    for path in find_configs(db, config)? {
        insert.execute([path])?;
    }
    Ok(())
}

fn add_asked_for(db: &Connection, why: &str, found: Vec<AskedFor>) -> rusqlite::Result<()> {
    let mut insert =
        db.prepare("INSERT OR IGNORE INTO temp.uncertain_uses VALUES (?, ?, 'possibly', ?, ?)")?;
    for AskedFor { path, name, seen_at } in found {
        insert.execute((path, name, why, seen_at))?;
    }
    Ok(())
}

/// Whether a query asks only for whole files, whose name is `*`, as `unreached-files`
/// does. `add_script_names` has nothing for it, and reads all scripts.
pub(super) fn is_about_files(sql: &str) -> bool {
    static USES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)\buncertain_uses\b(\s+WHERE\s+name\s*=\s*'\*'\s*(?:\)|;|$|UNION\b))?")
            .expect("a valid pattern")
    });
    USES.captures_iter(sql).all(|found| found.get(1).is_some())
}

/// Names of TypeScript and JavaScript, so it doesn't matter that those of Python are
/// there already.
pub(super) fn add_script_names(
    db: &Connection,
    config: &Config,
    files: Option<&[String]>,
) -> Result<(), Problem> {
    db.execute_batch(HAS_SCRIPT_NAMES)?;
    let mut insert_name = db
        .prepare("INSERT OR IGNORE INTO temp.uncertain_uses VALUES (?1, ?2, 'possibly', ?3, ?4)")?;
    // The file itself is a question for those who look for files. `*` would mean it, so
    // `export * from "./a"` gets another name, if nothing says more about its file.
    let mut insert_all = db.prepare(
        "INSERT OR IGNORE INTO temp.uncertain_uses
         SELECT file_path, iif(name = '*', 'export *', name), 'possibly', ?2, ?3 FROM exports
         WHERE file_path = ?1 AND (
           name <> '*'
           OR NOT EXISTS (SELECT 1 FROM temp.uncertain_uses WHERE file_path = ?1 AND name = '*')
         )
         UNION
         SELECT file_path, name, 'possibly', ?2, ?3 FROM symbols
         WHERE file_path = ?1 AND is_default_export = 1",
    )?;
    for ScriptName { path, name, named_in, line, way } in find_script_names(db, config, files)? {
        let why = match way {
            Way::Text => "named_in_text",
            Way::Template => "named_by_computed_name",
            Way::Path => "loaded_by_computed_name",
        };
        let seen_at = format!("{named_in}:{line}");
        match name {
            Some(name) => insert_name.execute((path, name, why, seen_at))?,
            None => insert_all.execute((path, why, seen_at))?,
        };
    }
    Ok(())
}

/// Texts that name something in Python. Several tables come from them.
pub(super) fn add_name_mentions(
    db: &Connection,
    config: &Config,
    modules: &PythonModules,
    files: Option<&[String]>,
) -> Result<(), Problem> {
    if has_query_table(db, "name_mentions")? {
        return Ok(());
    }
    let mentions = find_name_mentions(db, config, modules, files)?;
    db.execute_batch(MENTIONS)?;
    let mut insert = db.prepare("INSERT INTO temp.name_mentions VALUES (?, ?, ?, ?, ?)")?;
    for mention in mentions {
        let place = (mention.named_in, mention.line, mention.is_note);
        insert.execute((mention.path, mention.name, place.0, place.1, place.2))?;
    }
    Ok(())
}

/// What code outside of the project can load, and what code in it loads by a name
/// that it puts together.
fn add_modules(db: &Connection, modules: &PythonModules) -> rusqlite::Result<()> {
    let mut files = db.prepare("SELECT path FROM files WHERE language = 'python'")?;
    let mut insert = db.prepare("INSERT INTO temp.installed_modules VALUES (?)")?;
    let files = files.query_map([], |row| row.get::<_, String>(0))?;
    for file in files {
        let file = file?;
        if modules.is_installed(&file) {
            insert.execute([file])?;
        }
    }
    let mut sources = db.prepare(
        "SELECT DISTINCT i.source FROM files f CROSS JOIN imports i ON i.file_path = f.path
         WHERE f.language = 'python' AND i.resolved_path IS NULL AND i.source NOT GLOB '.*'",
    )?;
    let mut insert = db.prepare("INSERT INTO temp.outside_modules VALUES (?)")?;
    for source in sources.query_map([], |row| row.get::<_, String>(0))? {
        let source = source?;
        if !comes_with_python(&source) {
            insert.execute([source])?;
        }
    }
    let mut names = db.prepare(
        "SELECT d.file_path, d.source_text, d.line_start
         FROM files f CROSS JOIN dynamic_imports d ON d.file_path = f.path
         WHERE f.language = 'python' AND d.source_kind = 'expression'",
    )?;
    let mut insert = db.prepare("INSERT INTO temp.computed_names VALUES (?, ?, ?)")?;
    let mut names = names.query([])?;
    while let Some(row) = names.next()? {
        let (file, expression, line): (String, String, u32) =
            (row.get(0)?, row.get(1)?, row.get(2)?);
        // Without a pattern, it can load any module.
        insert.execute((codemap_text::load_pattern_of(&expression, &file), file, line))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_query_for_whole_files_says_so_each_time() {
        for sql in [
            "SELECT 1 FROM uncertain_uses WHERE name = '*' UNION SELECT 1",
            "WITH a AS (SELECT * FROM uncertain_uses\n  WHERE name = '*') SELECT * FROM a",
            "SELECT * FROM uncertain_uses WHERE name = '*'",
        ] {
            assert!(is_about_files(sql), "{sql}");
        }
        for sql in [
            "SELECT * FROM uncertain_uses",
            "SELECT * FROM uncertain_uses WHERE name = '*' OR used = 'unknown'",
            "SELECT * FROM uncertain_uses WHERE name = '*' UNION SELECT * FROM uncertain_uses",
        ] {
            assert!(!is_about_files(sql), "{sql}");
        }
    }
}
