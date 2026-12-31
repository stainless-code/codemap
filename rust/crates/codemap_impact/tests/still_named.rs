//! Lines that only name something break when somebody deletes it, so an answer
//! without a caller and without a use says where they are.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_impact::{Directions, Impact, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

const OWN: &str = "export function f() {}\nexport const K = 1;\nexport type T = 1;\nexport enum E { A }\nexport class C {}\nexport default function main() {}\n";
const PRIVATE: &str = r#"{ "name": "p", "private": true, "exports": "./index.ts" }"#;
const PUBLIC: &str = r#"{ "name": "p", "version": "1.0.0", "exports": "./index.ts" }"#;

const NOTHING: [&str; 0] = [];

fn ask(package: &str, files: &[(&str, &str)], target: &str, direction: Directions) -> Impact {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    for (path, code) in [("package.json", package), ("a.ts", OWN)].iter().chain(files) {
        fs::write(root.join(path), code).unwrap();
    }
    let state = root.join(".codemap");
    fs::create_dir(&state).unwrap();
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let index = open_current(&config, &need, &mut |_| ()).unwrap();
    let question = ImpactQuestion { target, direction, ..ImpactQuestion::default() };
    find_impact(&index.db, Some(&config), &question).unwrap()
}

/// The places that the answer names.
fn named(package: &str, files: &[(&str, &str)], target: &str) -> Vec<String> {
    let impact = ask(package, files, target, Directions::Both);
    let Some(found) = impact.still_named else {
        assert!(!impact.answer.contains("break"), "{}", impact.answer);
        return Vec::new();
    };
    assert!(impact.answer.contains(&found.sentence()), "{}", impact.answer);
    found.places
}

#[test]
fn an_import_without_a_use_is_named() {
    let files = [("b.ts", "import { f, K, E, C } from './a';\nimport type { T } from './a';\n")];
    for (target, place) in
        [("f", "b.ts:1"), ("K", "b.ts:1"), ("E", "b.ts:1"), ("C", "b.ts:1"), ("T", "b.ts:2")]
    {
        assert_eq!(named(PRIVATE, &files, target), [place], "{target}");
    }
    let used = [("b.ts", "import { f, K } from './a';\nf();\nK;\n")];
    assert_eq!(named(PRIVATE, &used, "f"), NOTHING);
    assert_eq!(named(PRIVATE, &used, "K"), NOTHING);
    let in_component = [(
        "B.vue",
        "<script setup>\nimport { f } from './a';\n</script>\n<template lang=\"pug\"></template>\n",
    )];
    assert_eq!(named(PRIVATE, &in_component, "f"), NOTHING);
}

#[test]
fn a_name_is_followed_through_files_that_pass_it_on() {
    let files = [
        ("star.ts", "export * from './a';\n"),
        ("index.ts", "import './star';\nexport { f as go, K } from './star';\n"),
        ("b.ts", "import { go } from './index';\nimport main from './a';\n"),
        ("other.ts", "export { f as go } from './unlike';\n"),
        ("unlike.ts", "export function f() {}\n"),
    ];
    let impact = ask(PRIVATE, &files, "K", Directions::Both);
    assert!(
        impact.answer.ends_with(
            "1 line still imports it or passes it on, and breaks without it: index.ts:2."
        ),
        "{}",
        impact.answer
    );
    assert_eq!(named(PRIVATE, &files, "main"), ["b.ts:2"]);
    let both = ask(PRIVATE, &files[..3], "f", Directions::Up);
    let sentence =
        "2 lines in 2 files still import it or pass it on, and break without it, first b.ts:1.";
    assert!(both.answer.contains(sentence), "{}", both.answer);
    assert!(ask(PRIVATE, &files[..3], "f", Directions::Down).still_named.is_none());
}

/// The answer names that file already: the package offers it.
#[test]
fn a_line_of_a_published_package_is_said_once() {
    let index = ("index.ts", "export { f } from './a';\n");
    assert_eq!(named(PUBLIC, &[index], "f"), NOTHING);
    let more = [index, ("b.ts", "import { f } from './index';\n")];
    assert_eq!(named(PUBLIC, &more, "f"), ["b.ts:1"]);
}
