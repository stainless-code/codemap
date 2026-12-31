//! A name in a `package.json` can lead to several files. The index follows one,
//! and an answer about another one names the import.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_impact::{Impact, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

const PACKAGE: &str = r##"{
  "name": "p",
  "private": true,
  "main": "./index.js",
  "imports": {
    "#state": { "types": "./client.js", "browser": "./client.js", "default": "./server.js" },
    "#same": { "browser": "./server.js", "default": "./server.js" }
  }
}"##;
const FILES: [(&str, &str); 6] = [
    ("package.json", PACKAGE),
    ("index.js", "import { save, K } from '#state';\nimport './same.js';\nsave(K);\n"),
    ("same.js", "import * as state from '#same';\nstate.save();\n"),
    ("client.js", "export { save } from './deep.js';\nexport const K = 1;\nexport class C {}\n"),
    ("deep.js", "export function save() {}\n"),
    ("server.js", "export function save() {}\nexport const K = 1;\n"),
];

fn ask(target: &str, in_path: Option<&str>) -> Impact {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    for (path, code) in FILES {
        fs::write(root.join(path), code).unwrap();
    }
    let state = root.join(".codemap");
    fs::create_dir(&state).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let index = open_current(&config, &need, &mut |_| ()).unwrap();
    let question = ImpactQuestion { target, in_path, ..ImpactQuestion::default() };
    find_impact(&index.db, Some(&config), &question).unwrap()
}

#[test]
fn an_import_under_a_condition_is_named() {
    let note = "1 file imports it only under the condition `browser`, first index.js:1";
    for (target, file) in [("save", "deep.js"), ("K", "client.js")] {
        let impact = ask(target, Some(file));
        assert!(impact.note.as_ref().is_some_and(|text| text.contains(note)), "{impact}");
        let found = &impact.not_checked.unwrap().conditional_imports;
        assert_eq!(found.len(), 1, "{target}");
        assert_eq!((&*found[0].condition, &*found[0].first_import), ("browser", "index.js:1"));
    }
    let of_file = ask("client.js", None).to_string();
    let note = "1 file imports this file only under the condition `browser`, first index.js:1.";
    assert!(of_file.contains(note), "{of_file}");
}

#[test]
fn an_import_that_the_index_follows_is_no_news() {
    for (target, file) in [("save", "server.js"), ("K", "server.js"), ("C", "client.js")] {
        let impact = ask(target, Some(file));
        let found = impact.not_checked.map_or(0, |open| open.conditional_imports.len());
        assert_eq!(found, 0, "{target} in {file}");
    }
    assert!(!ask("server.js", None).to_string().contains("condition"));
}
