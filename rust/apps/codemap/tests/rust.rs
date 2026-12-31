//! Rust beside TypeScript: a preview behind the setting `rust`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod mixed;
#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;

use mixed::Mixed;
use project::codemap;

const RUST: Mixed = Mixed {
    setting: "rust",
    name: "Rust",
    ending: ".rs",
    files: &[
        (
            "Cargo.toml",
            "[package]\nname = \"x\"\nversion = \"0.1.0\"\nedition = \"2024\"\n\n[lib]\npath = \"app/lib.rs\"\n",
        ),
        ("app/lib.rs", "pub mod save;\npub mod store;\n"),
        (
            "app/save.rs",
            "pub fn save(x: u8) -> u8 {\n    load(x)\n}\n\nfn load(x: u8) -> u8 {\n    x\n}\n\n/// Lonely has no callers.\n#[deprecated]\npub fn lonely() {}\n\npub fn only_rust() {}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn saves() {\n        assert_eq!(save(1), 1);\n    }\n}\n",
        ),
        (
            "app/store.rs",
            "use crate::save::{only_rust, save};\n\npub trait Base {}\n\npub struct Store;\n\nimpl Base for Store {}\n\nimpl Store {\n    pub fn put(&self, x: u8) -> u8 {\n        save(x)\n    }\n}\n",
        ),
        ("app/broken.rs", "pub fn save( {\n"),
    ],
};

#[test]
fn answers_about_typescript_stay_as_they_are() {
    RUST.assert_that_answers_about_typescript_stay();
}

/// Without the setting, a file of Rust is only text. What Cargo builds is never read.
#[test]
fn the_setting_brings_the_symbols() {
    for (is_on, expected) in [(false, "0"), (true, "10")] {
        let (_folder, root) = RUST.project(is_on);
        fs::create_dir_all(root.join("target/debug")).unwrap();
        fs::write(root.join("target/debug/build.rs"), "pub fn built() {}\n").unwrap();
        let sql = "SELECT count(*) AS n FROM symbols WHERE file_path LIKE '%.rs'";
        let answer = codemap(&root, &["query", "--json", sql]);
        assert_eq!(answer.out, format!("[{{\"n\":{expected}}}]\n"));
    }
}

/// `Cargo.toml` decides where paths lead, so it belongs to what every command compares.
#[test]
fn an_index_stays_until_something_changes() {
    let (_folder, root) = RUST.project(true);
    let ask = || codemap(&root, &["query", "--json", "SELECT 1 AS n"]).err;
    assert!(!ask().contains("indexed"), "{}", ask());
    fs::write(root.join("Cargo.toml"), "[package]\nname = \"y\"\n").unwrap();
    assert!(ask().contains("indexed"));
}

#[test]
fn a_function_is_shown_and_found_around_a_hit() {
    let (_folder, root) = RUST.project(true);
    let shown = codemap(&root, &["show", "only_rust"]).out;
    assert!(shown.contains("app/save.rs:13"), "{shown}");
    let hit = codemap(&root, &["search", "save(x)", "--in", "app/store.rs"]).out;
    assert!(hit.contains("  put  10-12"), "{hit}");
    // The index holds an older state, so the file is read again.
    let changed = fs::read_to_string(root.join("app/store.rs")).unwrap();
    fs::write(root.join("app/store.rs"), format!("// new\n{changed}")).unwrap();
    let hit = codemap(&root, &["search", "save(x)", "--in", "app/store.rs"]).out;
    assert!(hit.contains("  put  11-13"), "{hit}");
}

#[test]
fn a_question_for_scripts_says_so() {
    RUST.assert_that_recipes_for_scripts_say_so();
}

/// The test stands in the file that it tests, and calls the function in a macro.
#[test]
fn an_edit_reaches_callers_and_tests() {
    let (_folder, root) = RUST.project(true);
    let answer = codemap(&root, &["impact", "save", "--in", "app/save.rs"]).out;
    for caller in ["put", "saves"] {
        assert!(answer.contains(caller), "{caller}: {answer}");
    }
    let answer = codemap(&root, &["affected", "app/store.rs", "app/save.rs"]).out;
    assert_eq!(answer, "app/save.rs\t(depth 0)\n");
    let question = "query --recipe importers-of-file --params target=app/save.rs";
    let answer = codemap(&root, &question.split(' ').collect::<Vec<_>>()).out;
    assert!(answer.contains("app/store.rs") && !answer.contains("app/lib.rs"), "{answer}");
}

/// A call leads to the first of them. Only the second one calls `inner`.
#[test]
fn a_function_for_each_system_is_one() {
    let (_folder, root) = RUST.project(true);
    let source = "
#[cfg(unix)]
pub fn each_system() {}
#[cfg(windows)]
pub fn each_system() { inner() }
fn inner() {}
pub struct Made;
impl From<u8> for Made { fn from(x: u8) -> Self { Made } }
impl From<u16> for Made { fn from(x: u16) -> Self { Made } }
impl Made { fn shown(&self) {} }
fn uses(one: Made) { each_system(); one.shown(); Vec::<u8>::new().shown(); }
";
    fs::write(root.join("app/twins.rs"), source).unwrap();
    fs::write(root.join("app/lib.rs"), "pub mod save;\npub mod store;\nmod twins;\n").unwrap();
    let shown = codemap(&root, &["impact", "inner", "--direction", "up"]).out;
    assert!(shown.contains("uses"), "{shown}");
    let shown = codemap(&root, &["impact", "Made.shown", "--direction", "up"]).out;
    assert!(shown.contains("1 direct caller") && !shown.contains("may call"), "{shown}");
}

/// An empty list would look like good news.
#[test]
fn a_list_that_leaves_out_rust_says_so() {
    let (_folder, root) = RUST.project(true);
    for recipe in [
        "exported-functions-without-callers",
        "unimported-exports",
        "unreached-files",
        "unused-imports",
    ] {
        let params = ["--params", "include_uncertain=1"];
        let question = [&["query", "--json", "--recipe", recipe][..], &params].concat();
        let answer = codemap(&root, &question);
        assert!(!answer.out.contains(".rs"), "{recipe}: {}", answer.out);
        let says = "This list leaves out 4 Rust files";
        assert!(answer.err.contains(says), "{recipe}: {}", answer.err);
    }
}

#[test]
fn a_call_is_found_by_the_last_part_of_its_path() {
    let (_folder, root) = RUST.project(true);
    fs::write(root.join("app/far.rs"), "fn far() {\n    crate::save::save(1);\n}\n").unwrap();
    let question = ["query", "--json", "--recipe", "find-call-sites", "--params", "callee=save"];
    let answer = codemap(&root, &question).out;
    assert!(answer.contains("\"callee_name\":\"crate::save::save\""), "{answer}");
}

#[test]
fn files_of_rust_are_not_edited() {
    let (_folder, root) = RUST.project(true);
    let before = fs::read_to_string(root.join("app/save.rs")).unwrap();
    let answer = codemap(&root, &["rename", "only_rust", "x", "--yes"]);
    assert_eq!(answer.code, Some(1), "{}", answer.out);
    let said = format!("{}{}", answer.out, answer.err);
    assert!(said.contains("codemap doesn't edit Rust files yet"), "{said}");
    assert_eq!(fs::read_to_string(root.join("app/save.rs")).unwrap(), before);
}
