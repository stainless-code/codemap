//! While another program updates the index, the function around a hit is the one
//! that the text of the file has.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use codemap_db::rusqlite::Connection;
use codemap_search::Enclosing;

const TEXTS: [(&str, &str); 2] =
    [("before", "function before() {\n  HIT;\n}\n"), ("after", "\nfunction after() {}\n")];

fn write_state(db: &Connection, state: usize) {
    let (name, text) = TEXTS[state];
    let transaction = db.unchecked_transaction().unwrap();
    db.execute_batch("DELETE FROM symbols; DELETE FROM files").unwrap();
    let file = "INSERT INTO files
                  (path, content_hash, size, line_count, language, last_modified, indexed_at)
                VALUES ('a.ts', ?, 1, 3, 'ts', 1, 1)";
    db.execute(file, [codemap_text::hash(text)]).unwrap();
    // In the index each has another place than in its text, to tell them apart.
    let symbol = "INSERT INTO symbols
                    (file_path, name, kind, line_start, line_end, signature, body_line_count)
                  VALUES ('a.ts', ? || ' of the index', 'function', 1, 3, '', 3)";
    db.execute(symbol, [name]).unwrap();
    transaction.commit().unwrap();
}

#[test]
fn a_function_belongs_to_the_text_that_was_read() {
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("index.db");
    let writer = codemap_db::open(&path).unwrap();
    codemap_db::create_tables(&writer).unwrap();
    let mut reader = codemap_db::open_read_only(&path).unwrap();
    let mut seen = Vec::new();
    for steps in 1..60 {
        write_state(&writer, 0);
        let other = codemap_db::open(&path).unwrap();
        let write = move || {
            write_state(&other, 1);
            false
        };
        reader.progress_handler(steps, Some(write)).unwrap();
        let found = Enclosing::new(Some(&reader)).read("a.ts", TEXTS[0].1).unwrap().unwrap();
        reader.progress_handler(0, None::<fn() -> bool>).unwrap();
        seen.push(found.at(2, "  HIT;", 2).unwrap().name);
    }
    // From the index as it was, or from the text itself.
    assert!(seen.iter().all(|name| name.starts_with("before")), "{seen:?}");
    assert!(seen.iter().any(|name| name == "before of the index"), "{seen:?}");
}
