//! What a language can ask of the interface, shown with one that doesn't exist: a
//! module is a folder, and each name of it has a file, as in Go. A line in a file
//! says in which folder all modules are.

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
    has: |path| path.ends_with(".shelf"),
    is_manifest: |_| false,
    what_counts: |_, _| String::new(),
    goes_by_names: true,
};

struct Shelves {
    root: PathBuf,
    top: Mutex<String>,
}

impl LanguageModules for Shelves {
    fn language(&self) -> &'static Language {
        &SHELF
    }

    fn find(&self, _: &str, module: &str, names: &[String]) -> Target {
        let folder = format!("{}/{module}", self.top.lock().unwrap());
        let files = names.iter().map(|name| format!("{folder}/{name}.shelf"));
        let mut there = files.filter(|file| self.root.join(file).is_file());
        match there.next() {
            Some(file) => Target::File(file),
            None if names.is_empty() && self.root.join(folder).is_dir() => Target::Folder,
            None => Target::Missing,
        }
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
        let shop = ["shop/open.shelf", "shop/key.shelf"];
        let places = ["old", "new"].iter().flat_map(|top| shop.map(|file| format!("{top}/{file}")));
        for path in places.chain(["all.shelf", "use.shelf", "says.shelf"].map(str::to_owned)) {
            let file = project.folder.path().join(&path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "").unwrap();
            project
                .db
                .execute("INSERT INTO files VALUES (?, '', 0, 0, 'shelf', 0, 0, 0, 0)", [&path])
                .unwrap();
        }
        for name in ["open", "key"] {
            project
                .db
                .execute(
                    "INSERT INTO imports (file_path, source, specifiers, line_number)
                     VALUES ('use.shelf', 'shop', '[]', 1)",
                    [],
                )
                .unwrap();
            project
                .db
                .execute(
                    "INSERT INTO import_specifiers (file_path, import_id, source, line, column_start,
                       column_end, imported_name, local_name, kind)
                     VALUES ('use.shelf', last_insert_rowid(), 'shop', 1, 0, 0, ?1, ?1, 'named')",
                    [name],
                )
                .unwrap();
        }
        project
    }

    /// Each run has its own, as in codemap.
    fn modules(&self) -> Modules {
        let root = self.folder.path().to_owned();
        let shelves = Shelves { root: root.clone(), top: Mutex::default() };
        Modules::new(&root, Tsconfig::None).with_language(Arc::new(shelves))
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
        self.rows("SELECT resolved_path FROM imports ORDER BY id")
    }

    fn edges_of_use(&self) -> Vec<String> {
        self.rows("SELECT to_path FROM dependencies WHERE from_path = 'use.shelf' ORDER BY 1")
    }
}

#[test]
fn a_language_goes_by_names_and_by_what_the_sources_say() {
    let project = Project::new();
    let modules = project.modules();
    modules.resolve_imports(&project.db).unwrap();
    let inputs = ResolverInputs::default();
    let coverage = modules.write_meta(&project.db, &inputs, 0).unwrap();
    assert_eq!(project.targets(), ["old/shop/open.shelf", "old/shop/key.shelf"]);
    assert_eq!(coverage.resolved, 2);
    assert!(!modules.is_library("use.shelf", "shop"));
    let edges = ["all.shelf", "old/shop/key.shelf", "old/shop/open.shelf"];
    assert_eq!(project.edges_of_use(), edges);

    // Nothing that counts for others.
    assert!(project.update().is_empty());

    let says = "INSERT INTO runtime_markers (file_path, kind, line_start, column_start, column_end,
                  detail) VALUES ('says.shelf', 'sys-path', 1, 0, 0, 'new')";
    project.db.execute(says, []).unwrap();
    assert_eq!(project.update(), ["use.shelf"]);
    assert_eq!(project.targets(), ["new/shop/open.shelf", "new/shop/key.shelf"]);
    let edges = ["all.shelf", "new/shop/key.shelf", "new/shop/open.shelf"];
    assert_eq!(project.edges_of_use(), edges);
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
    assert!(project.edges_of_use().is_empty());
}
