//! That the time for the uses through module objects grows with the loads in a
//! file, not with their square.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fmt::Write;
use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use codemap_impact::all_module_object_uses;
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

/// `#` is a number.
const SHAPES: [&str; 5] = [
    "lists.a# = lazy(() => import('./page'));",
    "lists.a# = async () => {\n  const page = await import('./page');\n  return page.save(page);\n};",
    "lists.a# = () => import('./page').then((page) => page.save);",
    "const page# = await import('./page');\npage#.save();",
    "const page# = require('./page');\npage#.save();",
];

#[test]
fn four_times_the_loads_take_four_times_the_steps() {
    for shape in SHAPES {
        let [few, many] = [200, 800].map(|loads| steps_for(shape, loads));
        assert!(many < few * 5, "{shape}\n{few} -> {many}");
    }
}

/// How often `SQLite` counted some steps. The time would depend on the computer.
fn steps_for(shape: &str, loads: u32) -> u32 {
    let mut code = String::new();
    for number in 0..loads {
        writeln!(code, "{}", shape.replace('#', &number.to_string())).unwrap();
    }
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    let state = root.join(".codemap");
    fs::create_dir(&state).unwrap();
    fs::write(root.join("page.ts"), "export const save = 1;").unwrap();
    fs::write(root.join("index.ts"), code).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let mut index = open_current(&config, &need, &mut |_| ()).unwrap();
    let steps = Arc::new(AtomicU32::new(0));
    let counted = Arc::clone(&steps);
    let count = move || {
        counted.fetch_add(1, Ordering::Relaxed);
        false
    };
    index.db.progress_handler(100, Some(count)).unwrap();
    assert!(!all_module_object_uses(&index.db).unwrap().is_empty(), "{shape}");
    steps.load(Ordering::Relaxed)
}
