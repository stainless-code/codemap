//! The expected copies come from the TypeScript version, which is tested with
//! the same tokens in `src/clone-cases.test.ts`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;

use codemap_clones::{Found, find_copies, store_tokens};
use codemap_db::rusqlite::Connection;
use codemap_text::CloneTokens;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    min_tokens: u64,
    /// Each token is on a line of its own.
    tokens_of_files: BTreeMap<String, String>,
    is: Vec<Group>,
}

#[derive(Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Group {
    token_length: u32,
    copies: Vec<String>,
}

fn index(files: &BTreeMap<String, String>) -> Connection {
    let db = Connection::open_in_memory().unwrap();
    codemap_db::create_tables(&db).unwrap();
    for (path, text) in files {
        db.execute(
            "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
             VALUES (?, ?, 0, 0, 'ts', 0, 0)",
            [path, text],
        )
        .unwrap();
        let tokens: Vec<&str> = text.split_ascii_whitespace().collect();
        let lines: Vec<usize> = (1..=tokens.len()).collect();
        let tokens = CloneTokens {
            count: tokens.len().try_into().unwrap(),
            tokens: serde_json::to_string(&tokens).unwrap(),
            lines: serde_json::to_string(&lines).unwrap(),
        };
        store_tokens(&db, text, &tokens).unwrap();
    }
    db
}

fn groups(db: &Connection) -> Vec<Group> {
    db.prepare(
        "SELECT token_length, instance_count,
           (SELECT json_group_array(
              format('%s %d %d-%d', file_path, token_start, line_start, line_end) ORDER BY id)
            FROM clone_instances AS i
            WHERE group_id = g.id AND i.token_length = g.token_length)
         FROM clone_groups AS g ORDER BY id",
    )
    .unwrap()
    .query_map([], |row| {
        let copies: String = row.get(2)?;
        let copies: Vec<String> = serde_json::from_str(&copies).unwrap();
        assert_eq!(copies.len(), row.get::<_, u32>(1)? as usize);
        Ok(Group { token_length: row.get(0)?, copies })
    })
    .unwrap()
    .collect::<Result<_, _>>()
    .unwrap()
}

#[test]
fn finds_the_copies_of_the_typescript_version() {
    let cases: Vec<Case> = serde_json::from_str(include_str!("cases.json")).unwrap();
    for Case { name, min_tokens, tokens_of_files, is: expected } in cases {
        let db = index(&tokens_of_files);

        let Found { groups: count, instances } = find_copies(&db, min_tokens).unwrap();

        let is = groups(&db);
        assert_eq!(is, expected, "{name}");
        assert_eq!(count, is.len(), "{name}");
        assert_eq!(instances, is.iter().map(|group| group.copies.len()).sum::<usize>(), "{name}");
    }
}

#[test]
fn a_second_time_finds_what_is_there_then() {
    let files = [("a.ts", "0 1 2 3"), ("b.ts", "0 1 2 3")];
    let db = index(&files.map(|(path, text)| (path.to_owned(), text.to_owned())).into());
    assert_eq!(find_copies(&db, 4).unwrap(), Found { groups: 1, instances: 2 });
    assert_eq!(find_copies(&db, 4).unwrap(), Found { groups: 1, instances: 2 });

    db.execute("UPDATE files SET content_hash = 'new' WHERE path = 'b.ts'", []).unwrap();
    assert_eq!(find_copies(&db, 4).unwrap(), Found { groups: 0, instances: 0 });
    db.execute("DELETE FROM files", []).unwrap();
    find_copies(&db, 4).unwrap();

    let left: i64 =
        db.query_row("SELECT count(*) FROM clone_token_streams", [], |row| row.get(0)).unwrap();
    assert_eq!(left, 0);
}
