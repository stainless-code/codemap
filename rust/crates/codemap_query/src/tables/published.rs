//! Which modules of Python others may have installed. A `pyproject.toml` with a
//! `[build-system]` doesn't tell: every new application has one too.

use codemap_db::rusqlite::{self, Connection};
use codemap_mentions::{Problem, Publishing, find_publishing};
use codemap_modules::{BuiltPackage, PythonModules};
use codemap_project::Config;
use codemap_text::is_python_manifest;
use rustc_hash::FxHashSet;

pub(super) const TABLES: &str = "
    DROP TABLE IF EXISTS temp.installed_modules;
    CREATE TEMP TABLE installed_modules (path, manifest);
    DROP TABLE IF EXISTS temp.kept_packages;
    CREATE TEMP TABLE kept_packages (manifest PRIMARY KEY)";

/// Fills `installed_modules` with those of published packages, and `kept_packages`
/// with the manifests of the others. Reads `name_mentions`.
pub(super) fn fill(
    db: &Connection,
    config: &Config,
    modules: &PythonModules,
    files: Option<&[String]>,
) -> Result<(), Problem> {
    let built = files_of_packages(db, modules)?;
    if built.is_empty() {
        return Ok(());
    }
    let publishing = find_publishing(config, files)?;
    let started = manifests_of_started(db, modules)?;
    let mut insert = db.prepare("INSERT INTO temp.installed_modules VALUES (?, ?)")?;
    let mut keep = db.prepare("INSERT OR IGNORE INTO temp.kept_packages VALUES (?)")?;
    for (file, package) in built {
        if !is_published(package, &publishing, &started) {
            keep.execute([&package.manifest])?;
        } else if !is_for_itself(&file) {
            insert.execute([&file, &package.manifest])?;
        }
    }
    Ok(())
}

fn files_of_packages<'a>(
    db: &Connection,
    modules: &'a PythonModules,
) -> rusqlite::Result<Vec<(String, &'a BuiltPackage)>> {
    let mut files = db.prepare("SELECT path FROM files WHERE language = 'python' ORDER BY path")?;
    let files = files.query_map([], |row| row.get::<_, String>(0))?;
    let mut built = Vec::new();
    for file in files {
        let file = file?;
        if let Some(package) = modules.package_with_file(&file) {
            built.push((file, package));
        }
    }
    Ok(built)
}

/// Packages of which a server runs the app: `uvicorn shop.main:app` or
/// `gunicorn "shop:create_app()"` in a `Dockerfile`. A notebook only shows one.
fn manifests_of_started<'a>(
    db: &Connection,
    modules: &'a PythonModules,
) -> rusqlite::Result<FxHashSet<&'a str>> {
    let mut apps = db.prepare(
        "SELECT DISTINCT path, named_in FROM temp.name_mentions
         WHERE is_note = 0 AND ('_' || name || '_' GLOB '*_app_*' OR name = 'application')
           AND named_in NOT GLOB '*.py' AND named_in NOT GLOB '*.ipynb'",
    )?;
    let mut apps = apps.query([])?;
    let mut manifests = FxHashSet::default();
    while let Some(row) = apps.next()? {
        // An entry point there is what those who install it get.
        if !is_python_manifest(row.get_ref(1)?.as_str()?) {
            let package = modules.package_with_file(row.get_ref(0)?.as_str()?);
            manifests.extend(package.map(|package| &*package.manifest));
        }
    }
    Ok(manifests)
}

/// Where the signs contradict each other, it is: then nobody loses code that others use.
fn is_published(
    package: &BuiltPackage,
    publishing: &Publishing,
    started: &FxHashSet<&str>,
) -> bool {
    publishing.command.is_some()
        || package.name.as_deref().is_some_and(|name| publishing.installs(name))
        || package.is_described && !started.contains(&*package.manifest)
}

/// `shop/_db.py` and `shop/_vendor/url.py`: the name asks others to leave it alone.
fn is_for_itself(file: &str) -> bool {
    file.split('/').any(|part| part.starts_with('_') && !part.starts_with("__"))
}
