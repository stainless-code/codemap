//! Names that nobody imports because a framework gives them to every file.
//!
//! When Nuxt builds an app, it writes `import { useCart } from "#imports"` into
//! each file that uses the name. Here, each such import is a row of `imports` too.
//! Its `kind` is `given`, and its place is the first use, since nobody has written
//! it. So everything that follows imports follows these.

mod nuxt;

use std::collections::BTreeMap;

use codemap_text::js;
use rusqlite::{Connection, params};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::update::write_edges;
use nuxt::{Gives, Side};

/// The files that give a name on one side, those of the app before its layers.
type Names = FxHashMap<(Side, String), Vec<Giver>>;

#[derive(Clone, Debug)]
struct Giver {
    file: String,
    /// The app is 0, a layer comes behind it.
    root: usize,
    /// As the file calls it: `useCart` or `default`.
    export: String,
    is_type: bool,
    /// Nuxt knows it as a tag, the others as names in code.
    is_component: bool,
}

/// One name that a file takes. In the order of the rows.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
struct Taken {
    target: String,
    line: u32,
    column_start: u32,
    column_end: u32,
    name: String,
    export: String,
    is_type: bool,
    is_component: bool,
}

/// By file. All of the project, because any file can give a name or take it away.
type Wanted = BTreeMap<String, Vec<Taken>>;

/// Whether a file gives `export` under the same name when it moves from `old` to
/// `new`. `configs` are the paths of all `nuxt.config.*`.
pub fn is_given_after_move(configs: &[String], export: &str, old: &str, new: &str) -> bool {
    let given = |path: &str| {
        let apps = nuxt::apps(configs);
        let of_root = |app: &nuxt::App| {
            let roots = app.roots.iter().filter(|root| path.starts_with(root.as_str()));
            let root = roots.max_by_key(|root| root.len())?;
            Some((root.len(), app.folder.clone()))
        };
        let (root, app) = apps.iter().filter_map(of_root).max()?;
        let below = &path[root..];
        let (sides, name) = match nuxt::gives(below, below.starts_with("app/"))? {
            Gives::Exports(sides) if export == "default" => (sides, nuxt::name_of_default(path)),
            Gives::Exports(sides) => (sides, export.to_owned()),
            Gives::Component => (&[Side::App][..], nuxt::name_of_component(inside(below))),
        };
        Some((app, sides.to_vec(), name))
    };
    given(old) == given(new)
}

/// Below the folder `components/`.
fn inside(path: &str) -> &str {
    path.split_once("components/").map_or("", |(_, inside)| inside)
}

/// Writes the rows as they have to be, and says for which files that made a
/// difference. Costs one look at the paths where no framework does this.
pub(crate) fn update(db: &Connection) -> rusqlite::Result<Vec<String>> {
    let configs = configs(db)?;
    let stored = stored(db)?;
    if configs.is_empty() && stored.is_empty() {
        return Ok(Vec::new());
    }
    let mut wanted = Wanted::new();
    for app in nuxt::apps(&configs) {
        let names = names_of(db, &app)?;
        take(db, &app, &names, &mut wanted)?;
    }
    for taken in wanted.values_mut() {
        taken.sort_unstable();
    }
    let mut changed: Vec<String> = stored
        .iter()
        .filter(|(file, taken)| wanted.get(*file) != Some(taken))
        .map(|(file, _)| file.clone())
        .collect();
    changed.extend(wanted.keys().filter(|file| !stored.contains_key(*file)).cloned());
    changed.sort_unstable();
    for file in &changed {
        write(db, file, wanted.get(file).map_or(&[], Vec::as_slice))?;
    }
    Ok(changed)
}

/// The files whose names are followed to every use. Not those that give a name which
/// another file gives too, and none that only the config of the app would name.
pub fn followed_files(db: &Connection) -> rusqlite::Result<FxHashSet<String>> {
    let mut followed = FxHashSet::default();
    for app in nuxt::apps(&configs(db)?) {
        let names = names_of(db, &app)?;
        followed.extend(names.values().flatten().map(|giver| giver.file.clone()));
        for givers in names.values() {
            for giver in givers {
                let is_other = |other: &Giver| {
                    (other.root, other.is_component) == (giver.root, giver.is_component)
                        && other.file != giver.file
                };
                if givers.iter().any(is_other) {
                    followed.remove(&giver.file);
                }
            }
        }
    }
    Ok(followed)
}

fn configs(db: &Connection) -> rusqlite::Result<Vec<String>> {
    db.prepare(
        "SELECT path FROM files
         WHERE path GLOB '*nuxt.config.*' AND (path GLOB 'nuxt.*' OR path GLOB '*/nuxt.*')",
    )?
    .query_map([], |row| row.get(0))?
    .collect()
}

fn names_of(db: &Connection, app: &nuxt::App) -> rusqlite::Result<Names> {
    let mut names = Names::default();
    let mut paths =
        db.prepare("SELECT path FROM files WHERE path >= ?1 AND path < ?1 || '\u{10ffff}'")?;
    let mut exports = db.prepare(
        "SELECT name, is_default, is_type_only OR kind = 'type' FROM exports
         WHERE file_path = ? AND name <> '*' ORDER BY id",
    )?;
    for (root, folder) in app.roots.iter().enumerate() {
        let files: Vec<String> =
            paths.query_map([folder], |row| row.get(0))?.collect::<rusqlite::Result<_>>()?;
        let is_of_layer = |rest: &str| root == 0 && rest.starts_with("layers/");
        let below = |file: &'_ String| file[folder.len()..].to_owned();
        let has_app_folder = nuxt::has_app_folder(files.iter().map(|file| &file[folder.len()..]));
        for file in &files {
            let path = below(file);
            if is_of_layer(&path) {
                continue;
            }
            let giver = |export: &str, is_type, is_component| Giver {
                file: file.clone(),
                root,
                export: export.to_owned(),
                is_type,
                is_component,
            };
            match nuxt::gives(&path, has_app_folder) {
                Some(Gives::Exports(sides)) => {
                    let found = exports.query_map([file], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?, row.get(2)?))
                    })?;
                    for export in found {
                        let (export, is_default, is_type) = export?;
                        let name =
                            if is_default { nuxt::name_of_default(file) } else { export.clone() };
                        for side in sides {
                            let givers = names.entry((*side, name.clone())).or_default();
                            givers.push(giver(&export, is_type, false));
                        }
                    }
                }
                Some(Gives::Component) => {
                    let name = nuxt::name_of_component(inside(&path));
                    for name in [format!("Lazy{name}"), name] {
                        names
                            .entry((Side::App, name))
                            .or_default()
                            .push(giver("default", false, true));
                    }
                }
                None => {}
            }
        }
    }
    Ok(names)
}

/// Finds the uses of the names that nothing in their file declares.
fn take(
    db: &Connection,
    app: &nuxt::App,
    names: &Names,
    wanted: &mut Wanted,
) -> rusqlite::Result<()> {
    let mut uses = db.prepare(
        r#"SELECT file_path, line_start, column_start, column_end, kind, scope_local_id
           FROM "references"
           WHERE name = ?1 AND kind <> 'member' AND unindexed_scope_local_id IS NULL
             AND file_path >= ?2 AND file_path < ?2 || char(1114111)
           ORDER BY file_path, line_start, column_start"#,
    )?;
    let mut by_name: Vec<(&(Side, String), &Vec<Giver>)> = names.iter().collect();
    by_name.sort_unstable_by_key(|(name, _)| *name);
    for ((side, name), givers) in by_name {
        let found = uses.query_map([name, &app.folder], |row| {
            Ok((
                row.get::<_, String>(0)?,
                (row.get(1)?, row.get(2)?, row.get(3)?),
                row.get::<_, String>(4)?,
                row.get::<_, u32>(5)?,
            ))
        })?;
        for one in found {
            let (file, (line, column_start, column_end), kind, scope) = one?;
            let is_type = kind == "type";
            let is_server = app.roots.iter().any(|root| {
                file.strip_prefix(root.as_str()).is_some_and(|path| path.starts_with("server/"))
            });
            if is_server != (*side == Side::Server) {
                continue;
            }
            let Some(giver) = the_giver(givers, &kind) else { continue };
            let of_file = wanted.entry(file.clone()).or_default();
            if let Some(known) = of_file.iter_mut().find(|taken| taken.name == *name) {
                known.is_type &= is_type;
                continue;
            }
            if giver.file == file || is_declared(db, &file, name, scope)? {
                continue;
            }
            of_file.push(Taken {
                target: giver.file.clone(),
                line,
                column_start,
                column_end,
                name: name.clone(),
                export: giver.export.clone(),
                is_type,
                is_component: giver.is_component,
            });
        }
    }
    wanted.retain(|_, taken| !taken.is_empty());
    Ok(())
}

/// The app wins over its layers. Where one of them has the name twice, nobody
/// knows which is meant.
fn the_giver<'a>(givers: &'a [Giver], kind: &str) -> Option<&'a Giver> {
    let mut fitting = givers.iter().filter(|giver| {
        giver.is_component == (kind == "jsx") && (kind == "type" || !giver.is_type)
    });
    let first = fitting.next()?;
    let has_other = fitting.any(|other| other.root == first.root && other.file != first.file);
    (!has_other).then_some(first)
}

/// Whether the file has a name of its own there, or imports it.
fn is_declared(db: &Connection, file: &str, name: &str, scope: u32) -> rusqlite::Result<bool> {
    db.prepare_cached(
        "SELECT EXISTS (
           SELECT 1 FROM import_specifiers p LEFT JOIN imports i ON i.id = p.import_id
           WHERE p.file_path = ?1 AND p.local_name = ?2 AND i.kind IS NOT 'given'
         ) OR EXISTS (
           WITH RECURSIVE around(id) AS (
             VALUES (?3)
             UNION
             SELECT s.parent_local_id FROM around
             JOIN scopes s ON s.file_path = ?1 AND s.local_id = around.id
             WHERE s.parent_local_id IS NOT NULL
           )
           SELECT 1 FROM symbols
           WHERE file_path = ?1 AND name = ?2 AND scope_local_id IN (SELECT id FROM around)
             AND kind NOT IN ('component', 'getter', 'method', 'property', 'setter')
         )",
    )?
    .query_row(params![file, name, scope], |row| row.get(0))
}

fn stored(db: &Connection) -> rusqlite::Result<Wanted> {
    let mut found = Wanted::new();
    let mut rows = db.prepare(
        "SELECT i.file_path, i.resolved_path, p.line, p.column_start, p.column_end,
                p.local_name, p.imported_name, p.is_type_only, i.source = '#components'
         FROM imports i CROSS JOIN import_specifiers p ON p.import_id = i.id
         WHERE i.kind = 'given'",
    )?;
    let rows = rows.query_map([], |row| {
        let taken = Taken {
            target: row.get(1)?,
            line: row.get(2)?,
            column_start: row.get(3)?,
            column_end: row.get(4)?,
            name: row.get(5)?,
            export: row.get(6)?,
            is_type: row.get(7)?,
            is_component: row.get(8)?,
        };
        Ok((row.get::<_, String>(0)?, taken))
    })?;
    for row in rows {
        let (file, taken) = row?;
        found.entry(file).or_default().push(taken);
    }
    for taken in found.values_mut() {
        taken.sort_unstable();
    }
    Ok(found)
}

/// One row of `imports` for each file that gives something.
fn write(db: &Connection, file: &str, taken: &[Taken]) -> rusqlite::Result<()> {
    for sql in [
        "DELETE FROM import_specifiers WHERE import_id IN (
           SELECT id FROM imports WHERE file_path = ? AND kind = 'given'
         )",
        "DELETE FROM imports WHERE file_path = ? AND kind = 'given'",
    ] {
        db.prepare_cached(sql)?.execute([file])?;
    }
    for of_target in taken.chunk_by(|a, b| a.target == b.target) {
        let Some(first) = of_target.first() else { continue };
        // Both are modules of Nuxt that have all these names.
        let source = if first.is_component { "#components" } else { "#imports" };
        let names: Vec<&str> = of_target.iter().map(|one| one.name.as_str()).collect();
        let is_type = of_target.iter().all(|one| one.is_type);
        db.prepare_cached(
            "INSERT INTO imports
               (file_path, source, kind, resolved_path, specifiers, is_type_only, line_number)
             VALUES (?, ?, 'given', ?, ?, ?, ?)",
        )?
        .execute(params![
            file,
            source,
            first.target,
            js::stringify(&names),
            is_type,
            first.line
        ])?;
        let import = db.last_insert_rowid();
        for one in of_target {
            let kind = if one.export == "default" { "default" } else { "named" };
            db.prepare_cached(
                "INSERT INTO import_specifiers
                   (file_path, import_id, source, line, column_start, column_end,
                    imported_name, local_name, kind, is_type_only)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )?
            .execute(params![
                file,
                import,
                source,
                one.line,
                one.column_start,
                one.column_end,
                one.export,
                one.name,
                kind,
                one.is_type
            ])?;
        }
    }
    write_edges(db, file)
}
