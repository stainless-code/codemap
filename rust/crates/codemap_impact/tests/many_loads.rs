//! That the time for the uses through module objects grows with the loads in a
//! file and with the files, not with their square.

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

/// In Python, a module has the names that it imports, too. Each user of one asks what
/// stands behind them.
#[test]
fn a_module_with_many_imports_is_looked_at_once() {
    let [few, many] = [20, 80].map(|count| {
        let mut tools = String::new();
        let mut files = Vec::new();
        for number in 0..count {
            writeln!(tools, "import part{number}\ndef tool{number}(): pass").unwrap();
            files.push((format!("part{number}.py"), "def run(): pass\n".to_owned()));
            let user =
                format!("import tools\nfrom tools import part{number}\npart{number}.run()\n");
            files.push((format!("user{number}.py"), user));
        }
        files.push(("tools.py".to_owned(), tools));
        steps_in(&files)
    });
    eprintln!("{few} -> {many}");
    assert!(many < few * 8, "{few} -> {many}");
}

fn steps_for(shape: &str, loads: u32) -> u32 {
    let mut code = String::new();
    for number in 0..loads {
        writeln!(code, "{}", shape.replace('#', &number.to_string())).unwrap();
    }
    let page = ("page.ts".to_owned(), "export const save = 1;".to_owned());
    steps_in(&[page, ("index.ts".to_owned(), code)])
}

/// How often `SQLite` counted some steps. The time would depend on the computer.
fn steps_in(files: &[(String, String)]) -> u32 {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    let state = root.join(".codemap");
    fs::create_dir(&state).unwrap();
    fs::write(state.join("config.json"), r#"{"python":true}"#).unwrap();
    for (path, text) in files {
        fs::write(root.join(path), text).unwrap();
    }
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
    assert!(!all_module_object_uses(&index.db).unwrap().is_empty());
    steps.load(Ordering::Relaxed)
}
