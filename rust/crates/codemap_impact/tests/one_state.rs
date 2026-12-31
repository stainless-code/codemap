//! While another program updates the index, an answer comes from the state before
//! or from the one after, and never from both.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use codemap_impact::{Directions, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;
use rusqlite::Connection;

const EDGES: [&[(&str, &str)]; 2] = [&[("a", "b"), ("b", "c")], &[("a", "d"), ("b", "d")]];

/// Where `a` is defined, and who calls whom.
fn write_state(db: &Connection, state: usize) {
    let transaction = db.unchecked_transaction().unwrap();
    db.execute_batch("DELETE FROM symbols; DELETE FROM main.calls; DELETE FROM dependencies")
        .unwrap();
    let file = ["a.ts", "d.ts"][state];
    let symbol = "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature)
                  VALUES (?, 'a', 'function', 1, 1, '')";
    db.execute(symbol, [file]).unwrap();
    for (from, to) in EDGES[state] {
        let call = "INSERT INTO main.calls (file, caller_name, caller_scope, callee_name,
                                       line_start, column_start, column_end)
                    SELECT id, ?1, 'function', ?2, 1, 0, 1 FROM file_numbers
                    WHERE path = ?1 || '.ts'";
        db.execute(call, [from, to]).unwrap();
        let import =
            "INSERT INTO dependencies (from_path, to_path) VALUES (? || '.ts', ? || '.ts')";
        db.execute(import, [from, to]).unwrap();
    }
    transaction.commit().unwrap();
}

fn ask(reader: &Connection, target: &str) -> String {
    let direction = Directions::Down;
    let question =
        ImpactQuestion { target, direction, depth: Some(0), ..ImpactQuestion::default() };
    serde_json::to_string(&find_impact(reader, None, &question).unwrap()).unwrap()
}

#[test]
fn an_answer_does_not_mix_two_states_of_the_index() {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    for name in ["a", "b", "c", "d"] {
        fs::write(root.join(name).with_extension("ts"), "export {};\n").unwrap();
    }
    let state = root.join(".codemap");
    fs::create_dir_all(&state).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    open_current(&config, &need, &mut |_| ()).unwrap();
    let writer = codemap_db::open(&config.database).unwrap();
    let mut reader = codemap_db::open_read_only(&config.database).unwrap();

    for target in ["a", "a.ts"] {
        let whole = [0, 1].map(|state| {
            write_state(&writer, state);
            ask(&reader, target)
        });
        assert_ne!(whole[0], whole[1]);

        let writes = Arc::new(AtomicUsize::new(0));
        for steps in [1, 7, 40, 200] {
            let other = codemap_db::open(&config.database).unwrap();
            let count = Arc::clone(&writes);
            let write = move || {
                write_state(&other, count.fetch_add(1, Ordering::Relaxed) % 2);
                false
            };
            reader.progress_handler(steps * 25, Some(write)).unwrap();
            for _ in 0..3 {
                let answer = ask(&reader, target);
                assert!(whole.contains(&answer), "{answer}\nis none of\n{}", whole.join("\n"));
            }
        }
        reader.progress_handler(0, None::<fn() -> bool>).unwrap();
        assert!(writes.load(Ordering::Relaxed) > 10);
    }
}
