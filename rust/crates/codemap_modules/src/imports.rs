//! Fills `resolved_path` of all imports, and with it `dependencies`.

use rusqlite::{Connection, params};
use rustc_hash::FxHashMap;

use crate::resolver::{ImportKind, Resolver};

/// One place that names a module.
struct Import {
    source: Source,
    id: i64,
    file: String,
    specifier: String,
    kind: ImportKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Import,
    /// An import in a function of Python.
    LazyImport,
    /// Unlike an import, it leads only to files of the index.
    ReExport,
    Dynamic,
    /// `import("./a").A` loads nothing.
    Type,
}

impl Source {
    /// The order in which the edges of a file are written: each pair of files has
    /// only one, and the first wins.
    fn rank(self) -> u8 {
        match self {
            Self::Import => 0,
            Self::ReExport => 1,
            Self::LazyImport | Self::Dynamic | Self::Type => 2,
        }
    }
}

/// `?1` is a list of files, or NULL for all.
const IMPORTS: &str = "
    SELECT 'import', id, file_path, source, kind FROM imports
    WHERE (?1 IS NULL OR file_path IN (SELECT value FROM json_each(?1)))
      AND file_path NOT IN (SELECT path FROM structure_only_files)
    UNION ALL
    SELECT 're-export', id, file_path, re_export_source, 'import' FROM exports
    WHERE is_re_export = 1 AND re_export_source <> ''
      AND (?1 IS NULL OR file_path IN (SELECT value FROM json_each(?1)))
    UNION ALL
    SELECT source_kind, id, file_path, source_text, 'import' FROM dynamic_imports
    WHERE source_kind IN ('literal', 'type') AND source_text <> ''
      AND file_path NOT IN (SELECT path FROM structure_only_files)
      AND (?1 IS NULL OR file_path IN (SELECT value FROM json_each(?1)))";

/// Of all files, or only of these, whose rows are new.
pub(crate) fn resolve_imports(
    db: &Connection,
    resolver: &Resolver,
    files: Option<&[String]>,
) -> rusqlite::Result<()> {
    let places: FxHashMap<String, usize> = db
        .prepare("SELECT path FROM files ORDER BY rowid")?
        .query_map([], |row| row.get(0))?
        .enumerate()
        .map(|(place, path)| Ok((path?, place)))
        .collect::<rusqlite::Result<_>>()?;
    if let Some(python) = &resolver.python {
        python.add_folders(folders_on_search_path(db)?);
    }
    let mut imports = read_imports(db, files)?;
    // oxc-resolver remembers a tsconfig in the form in which it first met it, so
    // the order is part of the result.
    imports.sort_by_cached_key(|import| {
        (places.get(&import.file).copied(), import.source.rank(), import.id)
    });

    let mut update_import = db.prepare("UPDATE imports SET resolved_path = ? WHERE id = ?")?;
    let mut update_export =
        db.prepare("UPDATE exports SET re_export_resolved_path = ? WHERE id = ?")?;
    let mut update_dynamic =
        db.prepare("UPDATE dynamic_imports SET resolved_path = ? WHERE id = ?")?;
    let mut insert_edge = db.prepare(
        "INSERT OR IGNORE INTO dependencies (from_path, to_path, kind) VALUES (?, ?, ?)",
    )?;
    for Import { source, id, file, specifier, kind } in imports {
        let Some(target) = resolver.resolve(&file, &specifier, kind) else {
            continue;
        };
        let is_indexed = places.contains_key(&target);
        let (update, edge) = match source {
            Source::ReExport if !is_indexed => continue,
            Source::Import => (&mut update_import, Some("static")),
            Source::LazyImport => (&mut update_import, Some("dynamic")),
            Source::ReExport => (&mut update_export, (target != file).then_some("static")),
            Source::Dynamic => (&mut update_dynamic, (target != file).then_some("dynamic")),
            Source::Type => (&mut update_dynamic, None),
        };
        update.execute(params![target, id])?;
        if let Some(kind) = edge.filter(|_| is_indexed) {
            insert_edge.execute([&file, &target, kind])?;
        }
    }
    Ok(())
}

/// What files in Python add to `sys.path`.
fn folders_on_search_path(db: &Connection) -> rusqlite::Result<FxHashMap<String, Vec<String>>> {
    let mut statement = db.prepare(
        "SELECT file_path, detail FROM runtime_markers
         WHERE kind = 'sys-path' AND detail IS NOT NULL ORDER BY id",
    )?;
    let mut rows = statement.query([])?;
    let mut folders: FxHashMap<String, Vec<String>> = FxHashMap::default();
    while let Some(row) = rows.next()? {
        folders.entry(row.get(0)?).or_default().push(row.get(1)?);
    }
    Ok(folders)
}

fn read_imports(db: &Connection, files: Option<&[String]>) -> rusqlite::Result<Vec<Import>> {
    let files = files.map(|files| serde_json::Value::from(files).to_string());
    db.prepare(IMPORTS)?
        .query_map([files], |row| {
            Ok(Import {
                source: match row.get_ref(0)?.as_str()? {
                    "import" if row.get_ref(4)?.as_str()? == "lazy" => Source::LazyImport,
                    "import" => Source::Import,
                    "re-export" => Source::ReExport,
                    "type" => Source::Type,
                    _ => Source::Dynamic,
                },
                id: row.get(1)?,
                file: row.get(2)?,
                specifier: row.get(3)?,
                kind: match row.get_ref(4)?.as_str()? {
                    "require" => ImportKind::Require,
                    _ => ImportKind::Import,
                },
            })
        })?
        .collect()
}
