//! codemap neither changes nor deletes a file that isn't its own, wherever the
//! config leads it.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use codemap_db::rusqlite::Connection;
use tempfile::TempDir;

struct Project {
    folder: TempDir,
}

impl Project {
    fn new(config: &str) -> Self {
        let project = Self { folder: tempfile::tempdir().unwrap() };
        fs::create_dir_all(project.root().join(".codemap")).unwrap();
        fs::write(project.root().join("a.ts"), "export function a() {}\n").unwrap();
        fs::write(project.root().join(".codemap/config.json"), config).unwrap();
        project
    }

    fn root(&self) -> PathBuf {
        self.folder.path().join("project")
    }

    /// The exit code, and all that it says.
    fn codemap(&self, args: &[&str]) -> (i32, String) {
        let output = Command::new(env!("CARGO_BIN_EXE_codemap"))
            .current_dir(self.root())
            .env_remove("CODEMAP_ROOT")
            .env_remove("CODEMAP_STATE_DIR")
            .args(args)
            .output()
            .unwrap();
        let said = [output.stdout, output.stderr].concat();
        (output.status.code().unwrap(), String::from_utf8(said).unwrap())
    }
}

fn foreign(path: &Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch("CREATE TABLE precious (x); INSERT INTO precious VALUES (1);").unwrap();
}

const COUNT: &str = "SELECT count(*) AS n FROM files";
const WRITING: [&[&str]; 9] = [
    &["query", COUNT],
    &["--full"],
    &[],
    &["--files", "a.ts"],
    &["show", "a"],
    &["query", "--save-baseline", "mine", COUNT],
    &["query", "--recipe", "fan-in"],
    &["ingest-coverage", "a.ts"],
    &["query", "--drop-baseline", "mine"],
];

/// Tries everything that writes.
fn assert_untouched(project: &Project, file: &Path, reason: &str) {
    let before = fs::read(file).unwrap();
    for args in WRITING {
        let (code, said) = project.codemap(args);
        assert_eq!(code, 1, "{args:?}: {said}");
        assert!(said.contains(reason), "{args:?}: {said}");
        assert!(said.contains(file.file_name().unwrap().to_str().unwrap()), "{args:?}: {said}");
        assert_eq!(fs::read(file).unwrap(), before, "{args:?}: {said}");
    }
    let (code, said) = project.codemap(&["unlock", "--force"]);
    assert_eq!((code, fs::read(file).unwrap()), (0, before), "{said}");
}

#[test]
fn a_database_of_somebody_else_stays_as_it_is() {
    let project = Project::new(r#"{ "databasePath": "../victim.db" }"#);
    let victim = project.folder.path().join("victim.db");
    foreign(&victim);
    assert_untouched(&project, &victim, "`databasePath`");
}

/// Today's version leaves other tables alone, so it may have written into one.
#[test]
fn also_one_that_has_an_index_beside_its_own_tables() {
    let project = Project::new(r#"{ "databasePath": "../victim.db" }"#);
    let victim = project.folder.path().join("victim.db");
    assert_eq!(project.codemap(&["--full"]).0, 0);
    let db = Connection::open(&victim).unwrap();
    db.execute_batch(
        "PRAGMA application_id = 0;
         UPDATE meta SET value = '45' WHERE key = 'schema_version';
         CREATE TABLE precious (x); INSERT INTO precious VALUES (1);
         PRAGMA journal_mode = DELETE;",
    )
    .unwrap();
    drop(db);
    assert_untouched(&project, &victim, "`precious`");
}

#[test]
fn also_where_the_index_has_its_place() {
    let project = Project::new("{}");
    let victim = project.root().join(".codemap/index.db");
    foreign(&victim);
    assert_untouched(&project, &victim, "`precious`");
}

#[test]
fn a_file_that_is_no_database_stays_as_it_is() {
    let project = Project::new(r#"{ "databasePath": "../notes.txt" }"#);
    let notes = project.folder.path().join("notes.txt");
    fs::write(&notes, "What I must not forget.\n".repeat(40)).unwrap();
    assert_untouched(&project, &notes, "`databasePath`");
}

/// The first index is written beside the place where it goes.
#[test]
fn a_neighbour_stays_as_it_is() {
    let project = Project::new(r#"{ "databasePath": "../mine.db" }"#);
    let neighbour = project.folder.path().join("mine.db.new");
    foreign(&neighbour);
    let before = fs::read(&neighbour).unwrap();
    let (code, said) = project.codemap(&["query", COUNT]);
    assert_eq!(code, 0, "{said}");
    assert_eq!(fs::read(&neighbour).unwrap(), before);
}

#[test]
fn an_empty_file_outside_of_the_project_becomes_the_index() {
    let project = Project::new(r#"{ "databasePath": "../mine.db" }"#);
    let database = project.folder.path().join("mine.db");
    fs::write(&database, "").unwrap();
    for args in [&["query", COUNT][..], &["--full"]] {
        let (code, said) = project.codemap(args);
        assert_eq!(code, 0, "{said}");
    }
    let db = Connection::open(&database).unwrap();
    let sql = "SELECT path FROM files WHERE path = 'a.ts'";
    let path: String = db.query_row(sql, [], |row| row.get(0)).unwrap();
    assert_eq!(path, "a.ts");
}

/// Another program may use a file with the same name.
#[test]
fn a_lock_of_somebody_else_stays() {
    let project = Project::new("{}");
    let lock = project.root().join(".codemap/index.lock");
    for (text, is_own) in [("held by the other program", false), ("", true), ("{\"pid", true)] {
        fs::write(&lock, text).unwrap();
        let (code, said) = project.codemap(&["unlock", "--force"]);
        assert_eq!((code, lock.exists()), (i32::from(!is_own), !is_own), "{text:?}: {said}");
    }
}

/// Version 0.15.0 had a table for words, which SQLite keeps in five more.
#[test]
fn an_old_index_without_its_version_is_made_anew() {
    let project = Project::new("{}");
    let database = project.root().join(".codemap/index.db");
    let db = Connection::open(&database).unwrap();
    db.execute_batch(
        "CREATE TABLE files (path TEXT, content_hash TEXT, line_count INTEGER);
         CREATE VIRTUAL TABLE source_fts USING fts5(file_path, content);
         CREATE TABLE query_baselines (
           name TEXT PRIMARY KEY, sql TEXT, rows_json TEXT, row_count INTEGER, created_at INTEGER);
         INSERT INTO query_baselines VALUES ('mine', 'SELECT 1', '[]', 0, 1);",
    )
    .unwrap();
    drop(db);
    let (code, said) = project.codemap(&["query", "SELECT name FROM query_baselines"]);
    assert_eq!(code, 0, "{said}");
    assert!(said.contains("mine"), "{said}");
}
