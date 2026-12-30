//! The TypeScript version wrote the expected answers: `src/apply-cases.test.ts`.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::Path;

use codemap_edits::{Mode, Row, apply_rows};
use codemap_text::hash;
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::Value;

#[path = "../../../tasks/link.rs"]
mod link;

#[derive(Deserialize)]
struct Case {
    name: String,
    files: BTreeMap<String, Content>,
    #[serde(default)]
    links: BTreeMap<String, String>,
    /// What the files were when the index was made.
    indexed_texts: Option<BTreeMap<String, String>>,
    #[serde(default)]
    dry_run: bool,
    rows: Vec<Row>,
    answer: Value,
    changed_files: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Content {
    Text(String),
    Bytes(Vec<u8>),
}

impl Content {
    fn bytes(&self) -> &[u8] {
        match self {
            Self::Text(text) => text.as_bytes(),
            Self::Bytes(bytes) => bytes,
        }
    }
}

fn make(root: &Path, case: &Case) -> io::Result<()> {
    let folder_of = |path: &str| match root.join(path).parent() {
        Some(folder) => fs::create_dir_all(folder),
        None => Ok(()),
    };
    for (path, content) in &case.files {
        folder_of(path)?;
        fs::write(root.join(path), content.bytes())?;
    }
    for (path, target) in &case.links {
        folder_of(path)?;
        link::link(target, &root.join(path))?;
    }
    Ok(())
}

fn index(files: &BTreeMap<String, String>) -> rusqlite::Result<Connection> {
    let db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE files (path TEXT, content_hash TEXT)")?;
    for (path, text) in files {
        db.execute("INSERT INTO files VALUES (?, ?)", [path, &hash(text)])?;
    }
    Ok(db)
}

#[test]
fn writes_the_same_as_the_typescript_version() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("apply.json")).unwrap();
    for case in cases {
        let folder = tempfile::tempdir().unwrap();
        let root = folder.path().join("project");
        fs::create_dir(&root).unwrap();
        make(&root, &case).unwrap();
        let db = case.indexed_texts.as_ref().map(|files| index(files).unwrap());
        let mode = if case.dry_run { Mode::DryRun } else { Mode::Apply };

        let answer = apply_rows(db.as_ref(), &root, &case.rows, mode).unwrap();

        assert_eq!(serde_json::to_value(answer).unwrap(), case.answer, "{}", case.name);
        for (path, before) in &case.files {
            let changed = case.changed_files.get(path).map(String::as_bytes);
            let expected = changed.unwrap_or_else(|| before.bytes());
            assert_eq!(fs::read(root.join(path)).unwrap(), expected, "{}: {path}", case.name);
        }
        let left: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .filter(|name| name.to_string_lossy().contains("codemap-apply"))
            .collect();
        assert!(left.is_empty(), "{}: {left:?}", case.name);
    }
}
