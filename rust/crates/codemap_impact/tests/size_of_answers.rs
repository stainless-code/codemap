//! `explore` and `trace` say less in a large project, where an answer already
//! takes more questions.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fmt::Write;
use std::fs;

use codemap_impact::{ExploreQuestion, TraceQuestion, explore, trace};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;
use codemap_recipes::Catalog;
use rusqlite::Connection;
use serde_json::Value;
use tempfile::TempDir;

fn index_of(code: &str) -> (TempDir, Config, Connection) {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    fs::write(root.join("a.ts"), code).unwrap();
    let state = root.join(".codemap");
    fs::create_dir_all(&state).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    open_current(&config, &need, &mut |_| ()).unwrap();
    let db = codemap_db::open(&config.database).unwrap();
    (folder, config, db)
}

/// More files, of which only the number counts.
fn add_files(db: &Connection, count: u32) {
    let sql = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
               INSERT OR IGNORE INTO files
                 (path, content_hash, size, line_count, language, last_modified, indexed_at)
               SELECT 'more/' || i || '.ts', '', 1, 1, 'ts', 1, 1 FROM n";
    db.execute(sql, [count]).unwrap();
}

#[test]
fn explore_is_shorter_with_more_files() {
    let mut code = "export function hub() {\n".to_owned();
    (0..400).for_each(|index| writeln!(code, "  fn{index}();").unwrap());
    code.push_str("}\n");
    (0..400).for_each(|index| writeln!(code, "function fn{index}() {{}}").unwrap());
    let (_folder, config, db) = index_of(&code);
    let names = ["hub".to_owned()];
    for (more_files, limit) in [(1, 45_000), (500, 30_000), (5000, 18_000)] {
        add_files(&db, more_files);
        let question = ExploreQuestion { names: &names, ..ExploreQuestion::default() };
        let answer = serde_json::to_value(explore(&db, &config, &question).unwrap()).unwrap();
        let length = answer.to_string().len();
        assert!((limit / 2..limit + 1000).contains(&length), "{more_files} files: {length}");
        assert_eq!(answer["truncation"]["rows"], true);
    }
}

#[test]
fn trace_shows_less_code_with_more_files() {
    let long = |name: &str| format!("  // {name}{}\n", "x".repeat(4000));
    let code = format!(
        "export function foo() {{\n{}  return bar();\n}}\nfunction bar() {{\n{}  return 1;\n}}\n",
        long("foo"),
        long("bar")
    );
    let (_folder, config, db) = index_of(&code);
    let is_cut = |budget_chars| -> Value {
        let question =
            TraceQuestion { from: "foo", to: "bar", budget_chars, ..TraceQuestion::default() };
        let answer = trace(&db, &config, &Catalog::default(), &question).unwrap();
        serde_json::to_value(answer).unwrap()["truncated"].take()
    };
    assert_eq!(is_cut(None), false);
    add_files(&db, 6000);
    assert_eq!(is_cut(None), true);
    assert_eq!(is_cut(Some(15_000)), false);
}
