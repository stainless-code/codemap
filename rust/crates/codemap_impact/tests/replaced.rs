//! A function in an object that code replaces: a call through the object may
//! reach something else. The TypeScript version says that it certainly does
//! when the object only names the function (#816).

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_impact::{Directions, Edge, Impact, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

fn callers_of_run(files: &[(&str, &str)]) -> Impact {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    fs::write(root.join("package.json"), "{}").unwrap();
    for (name, code) in files {
        fs::write(root.join(name), code).unwrap();
    }
    let state = root.join(".codemap");
    fs::create_dir_all(&state).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let index = open_current(&config, &need, &mut |_| ()).unwrap();
    let question =
        ImpactQuestion { target: "run", direction: Directions::Up, ..ImpactQuestion::default() };
    find_impact(&index.db, Some(&config), &question).unwrap()
}

fn certain_callers(impact: &Impact) -> Vec<&str> {
    let calls = impact.matches.iter().filter(|one| one.edge == Edge::CalledBy);
    calls.map(|one| one.name.as_deref().unwrap()).collect()
}

#[track_caller]
fn assert_only_possible(files: &[(&str, &str)]) {
    let impact = callers_of_run(files);
    assert!(certain_callers(&impact).is_empty(), "{impact}");
    let possible = impact.possible_calls.unwrap();
    assert_eq!(possible.direct, 1);
    assert_eq!(possible.places[0].callee_name, "api.run");
}

#[track_caller]
fn assert_certain(files: &[(&str, &str)]) {
    let impact = callers_of_run(files);
    assert_eq!(certain_callers(&impact), ["go"], "{impact}");
    assert!(impact.possible_calls.is_none(), "{impact}");
}

const OTHER: &str = "function run() { return 1; }\nconst other = () => 2;\n";

#[test]
fn a_call_after_a_write_to_the_property_is_only_possible() {
    for object in ["{ run }", "{ run: run }"] {
        let code = format!(
            "{OTHER}export const api = {object};\napi.run = other;\nexport function go() {{ return api.run(); }}"
        );
        assert_only_possible(&[("a.ts", &code)]);
    }
}

#[test]
fn the_write_can_be_in_another_file() {
    let object = format!("{OTHER}export const api = {{ run }};");
    let write = "import { api } from './a';\napi.run = () => 3;";
    let call = "import { api } from './a';\nexport function go() { return api.run(); }";
    assert_only_possible(&[("a.ts", &object), ("b.ts", write), ("c.ts", call)]);
}

#[test]
fn object_assign_can_replace_it() {
    let code = format!(
        "{OTHER}export const api = {{ run }};\nObject.assign(api, {{ run: other }});\nexport function go() {{ return api.run(); }}"
    );
    assert_only_possible(&[("a.ts", &code)]);
}

#[test]
fn a_call_stays_certain_without_a_write_to_that_property() {
    let object = format!("{OTHER}export const api = {{ run, last: 0 }};\n");
    let call = "\nexport function go() { return api.run(); }";
    for use_of_object in ["", "api.last = 1;", "Object.assign({}, api);", "console.log(api);"] {
        assert_certain(&[("a.ts", &format!("{object}{use_of_object}{call}"))]);
    }
}

#[test]
fn a_call_beside_the_object_is_no_call_through_it() {
    let code = "function run() { return {}; }\nexport function go() {\n  const all = {};\n  Object.assign(all, run());\n  return all;\n}";
    assert_certain(&[("a.ts", code)]);
}
