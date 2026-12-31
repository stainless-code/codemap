//! Which exports a file takes out of a module that it loads when it runs. The
//! module has `a`, `b` and `c`, and `*` stands for all of them.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::collections::BTreeMap;
use std::fs;

use codemap_impact::{ImpactQuestion, all_module_object_uses, find_impact};
use codemap_index::{Need, Opened, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

const CASES: &str = include_str!("taken-by-loads.json");
const MODULE: &str = "export const a = 1;\nexport const b = 1;\nexport const c = 1;\n";

#[test]
fn no_export_that_a_load_takes_is_left_out() {
    // By the ending of the file, the code and what it takes.
    let cases: BTreeMap<String, BTreeMap<String, String>> = serde_json::from_str(CASES).unwrap();
    let cases = cases
        .iter()
        .flat_map(|(ending, cases)| cases.iter().map(move |(code, taken)| (ending, code, taken)));
    let mut files = vec![("other.js".to_owned(), "export const z = 1;".to_owned())];
    let mut expected = BTreeMap::new();
    for (index, (ending, code, taken)) in cases.enumerate() {
        let module = format!("mod{index}.js");
        files.push((module.clone(), MODULE.to_owned()));
        files.push((
            format!("use{index}.{ending}"),
            code.replace("./mod", &format!("./mod{index}")),
        ));
        expected.insert(module, (code, taken.clone()));
    }
    let (_folder, _, index) = open(&files);
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for one in all_module_object_uses(&index.db).unwrap() {
        found.entry(one.module).or_default().push(one.name);
    }
    for (module, (code, taken)) in expected {
        let found = found.remove(&module).unwrap_or_default();
        let is_all = found.iter().any(|name| name == "*");
        assert_eq!(if is_all { "*".to_owned() } else { found.join(" ") }, taken, "{code}");
    }
}

#[test]
fn a_constant_may_be_used_by_who_gets_its_module() {
    let files = [
        ("mod.js".to_owned(), MODULE.to_owned()),
        ("use.cjs".to_owned(), "register(require('./mod'));".to_owned()),
    ];
    let (_folder, config, index) = open(&files);
    let question = ImpactQuestion { target: "a", ..ImpactQuestion::default() };
    let answer = find_impact(&index.db, Some(&config), &question).unwrap().to_string();
    assert!(answer.contains("gets its whole module or object in use.cjs:1."), "{answer}");
}

fn open(files: &[(String, String)]) -> (tempfile::TempDir, Config, Opened) {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    fs::write(root.join("package.json"), "{}").unwrap();
    for (file, code) in files {
        fs::write(root.join(file), code).unwrap();
    }
    let state = root.join(".codemap");
    fs::create_dir_all(&state).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let index = open_current(&config, &need, &mut |_| ()).unwrap();
    (folder, config, index)
}
