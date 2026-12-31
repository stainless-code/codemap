//! What a language can ask of the interface, shown with two that don't exist. In
//! one, a line in a file says in which folder all modules are. The other resolves
//! its imports where it reads them.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use codemap_modules::{
    ImportFolders, Language, LanguageModules, Modules, Moves, ResolverInputs, Target, Tsconfig,
};
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use tempfile::TempDir;

static SHELF: Language = Language {
    name: "shelf",
    has: |path| path.rsplit('.').next() == Some("shelf"),
    is_manifest: |_| false,
    what_counts: |_, _| String::new(),
    resolves_while_reading: false,
    has_edges_from_names: false,
};

static BOX: Language = Language {
    name: "box",
    has: |path| path.rsplit('.').next() == Some("box"),
    resolves_while_reading: true,
    has_edges_from_names: false,
    ..SHELF
};

struct Shelves {
    language: &'static Language,
    root: PathBuf,
    top: Mutex<String>,
}

impl LanguageModules for Shelves {
    fn language(&self) -> &'static Language {
        self.language
    }

    fn find(&self, _: &str, module: &str) -> Target {
        let file = format!("{}/{module}.shelf", self.top.lock().unwrap());
        if self.root.join(&file).is_file() { Target::File(file) } else { Target::Missing }
    }

    fn could_be_in(&self, _: &str, _: &str, _: &str) -> bool {
        false
    }

    fn folders_of(&self, _: &str, _: &str) -> Vec<String> {
        Vec::new()
    }

    fn learn(&self, db: &Connection) -> rusqlite::Result<String> {
        let top = db.query_row(
            "SELECT coalesce(max(detail), 'old') FROM runtime_markers WHERE kind = 'sys-path'",
            [],
            |row| row.get(0),
        )?;
        self.top.lock().unwrap().clone_from(&top);
        Ok(top)
    }

    /// From each file to `all.shelf`.
    fn write_edges(&self, db: &Connection, files: Option<&[String]>) -> rusqlite::Result<()> {
        let files = files.map(|files| serde_json::Value::from(files).to_string());
        db.execute(
            "INSERT OR IGNORE INTO dependencies (from_path, to_path)
             SELECT path, 'all.shelf' FROM files
             WHERE path <> 'all.shelf'
               AND (?1 IS NULL OR path IN (SELECT value FROM json_each(?1)))",
            [files],
        )?;
        Ok(())
    }
}

struct Project {
    folder: TempDir,
    db: Connection,
}

impl Project {
    fn new() -> Self {
        let project = Self {
            folder: tempfile::tempdir().unwrap(),
            db: Connection::open_in_memory().unwrap(),
        };
        codemap_db::create_tables(&project.db).unwrap();
        let paths =
            ["old/shop.shelf", "new/shop.shelf", "all.shelf", "use.shelf", "says.shelf", "use.box"];
        for path in paths {
            let file = project.folder.path().join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "").unwrap();
            project
                .db
                .execute("INSERT INTO files VALUES (?, '', 0, 0, 'shelf', 0, 0, 0, 0)", [path])
                .unwrap();
        }
        for file in ["use.shelf", "use.box"] {
            project
                .db
                .execute(
                    "INSERT INTO imports (file_path, source, resolved_path, specifiers, line_number)
                     VALUES (?1, 'shop', iif(?1 = 'use.box', 'all.shelf', NULL), '[]', 1)",
                    [file],
                )
                .unwrap();
        }
        project
    }

    /// Each run has its own, as in codemap.
    fn modules(&self) -> Modules {
        let root = self.folder.path().to_owned();
        let modules = Modules::new(&root, Tsconfig::None);
        [&SHELF, &BOX].into_iter().fold(modules, |modules, language| {
            let shelves = Shelves { language, root: root.clone(), top: Mutex::default() };
            modules.with_language(Arc::new(shelves))
        })
    }

    /// After an edit of `says.shelf` alone.
    fn update(&self) -> Vec<String> {
        let modules = self.modules();
        let read = ["says.shelf".to_owned()];
        modules.resolve_imports_of(&self.db, &read).unwrap();
        let none = FxHashSet::default();
        let moves = Moves {
            read: &read.into_iter().collect(),
            added: &none,
            removed: &none,
            is_project_moved: false,
            are_packages_installed: false,
            import_folders: &ImportFolders::default(),
            other_commit: None,
        };
        modules.relink(&self.db, &moves).unwrap().changed
    }

    fn rows(&self, sql: &str) -> Vec<String> {
        let mut rows = self.db.prepare(sql).unwrap();
        rows.query_map([], |row| row.get(0)).unwrap().map(Result::unwrap).collect()
    }

    fn targets(&self) -> Vec<String> {
        self.rows("SELECT file_path || ' ' || resolved_path FROM imports ORDER BY id")
    }

    fn edges_of_use(&self) -> Vec<String> {
        self.rows("SELECT to_path FROM dependencies WHERE from_path = 'use.shelf' ORDER BY 1")
    }
}

#[test]
fn what_the_sources_say_moves_imports_of_other_files() {
    let project = Project::new();
    let modules = project.modules();
    modules.resolve_imports(&project.db).unwrap();
    let coverage = modules.write_meta(&project.db, &ResolverInputs::default(), 0).unwrap();
    assert_eq!(project.targets(), ["use.shelf old/shop.shelf", "use.box all.shelf"]);
    assert_eq!(coverage.resolved, 2);
    assert!(!modules.is_library("use.shelf", "shop"));
    assert_eq!(project.edges_of_use(), ["all.shelf", "old/shop.shelf"]);

    // Nothing that counts for others.
    assert_eq!(project.update(), [""; 0]);

    let says = "INSERT INTO runtime_markers (file_path, kind, line_start, column_start, column_end,
                  detail) VALUES ('says.shelf', 'sys-path', 1, 0, 0, 'new')";
    project.db.execute(says, []).unwrap();
    assert_eq!(project.update(), ["use.shelf"]);
    // Where a language resolves its imports itself, nobody else does.
    assert_eq!(project.targets(), ["use.shelf new/shop.shelf", "use.box all.shelf"]);
    assert_eq!(project.edges_of_use(), ["all.shelf", "new/shop.shelf"]);
}

/// A project without another language pays nothing, and its index is as before.
#[test]
fn javascript_alone_leaves_no_trace() {
    let project = Project::new();
    let modules = Modules::new(project.folder.path(), Tsconfig::None);
    modules.resolve_imports(&project.db).unwrap();
    modules.write_meta(&project.db, &ResolverInputs::default(), 0).unwrap();
    let keys =
        project.rows("SELECT key FROM meta WHERE key LIKE '%language%' OR key LIKE '%said%'");
    assert!(keys.is_empty(), "{keys:?}");
    assert_eq!(project.edges_of_use(), [""; 0]);
}
