//! Go beside TypeScript: a preview behind the setting `go`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "one promise needs the links between files")]
mod mixed;
#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;

use mixed::Mixed;
use project::codemap;

const GO: Mixed = Mixed {
    setting: "go",
    name: "Go",
    ending: ".go",
    files: &[
        ("go.mod", "module example.com/x\n\ngo 1.27\n"),
        (
            "app/save.go",
            "package app\n\nimport \"fmt\"\n\nfunc save(x int) int { return load(x) }\n\nfunc load(x int) int { return x }\n\n// Lonely has no callers.\nfunc Lonely() { fmt.Println(1) }\n\nfunc OnlyGo() {}\n",
        ),
        (
            "app/store.go",
            "package app\n\ntype Base struct{}\n\ntype Store struct{ Base }\n\nfunc (s *Store) put(x int) int {\n\treturn save(x)\n}\n",
        ),
        (
            "app/save_test.go",
            "package app\n\nimport \"testing\"\n\nfunc TestSave(t *testing.T) { save(2) }\n",
        ),
        ("app/broken.go", "package app\n\nfunc save(:\n"),
    ],
};

#[test]
fn answers_about_typescript_stay_as_they_are() {
    GO.assert_that_answers_about_typescript_stay();
}

/// Without the setting, a file of Go is only text.
#[test]
fn the_setting_brings_the_symbols() {
    for (is_on, expected) in [(false, "0"), (true, "9")] {
        let (_folder, root) = GO.project(is_on);
        let sql = "SELECT count(*) AS n FROM symbols WHERE file_path LIKE 'app/%'";
        let answer = codemap(&root, &["query", "--json", sql]);
        assert_eq!(answer.out, format!("[{{\"n\":{expected}}}]\n"));
    }
}

#[test]
fn a_function_is_shown_and_found_around_a_hit() {
    let (_folder, root) = GO.project(true);
    let shown = codemap(&root, &["show", "OnlyGo"]).out;
    assert!(shown.contains("app/save.go:12"), "{shown}");
    let hit = codemap(&root, &["search", "save(x)", "--in", "app/store.go"]).out;
    assert!(hit.contains("  put  7-9"), "{hit}");
}

/// An empty list would look like good news.
#[test]
fn what_needs_links_says_that_nobody_follows_them() {
    let (_folder, root) = GO.project(true);
    for question in [
        "impact save --in app/save.go",
        "affected app/save.go",
        "query --recipe importers-of-file --params target=app/save.go",
    ] {
        let answer = codemap(&root, &question.split(' ').collect::<Vec<_>>());
        let said = format!("{}{}", answer.out, answer.err);
        let is_said = ["doesn't follow", "only follows imports in TypeScript and JavaScript"];
        assert!(is_said.iter().any(|words| said.contains(words)), "{question}: {said}");
    }
    // Neither do the lists of unused things, whatever they are asked for.
    for recipe in ["exported-functions-without-callers", "unimported-exports", "unreached-files"] {
        let params = ["--params", "include_uncertain=1"];
        let question = [&["query", "--json", "--recipe", recipe][..], &params].concat();
        let answer = codemap(&root, &question);
        assert!(!answer.out.contains(".go"), "{recipe}: {}", answer.out);
    }
}

/// A `package` clause and the imports of others would have to change with it.
#[test]
fn files_of_go_do_not_move() {
    let (_folder, root) = GO.project(true);
    for (from, to) in [("app/save.go", "api/save.go"), ("app", "api")] {
        for how in ["--yes", "--dry-run"] {
            let answer = codemap(&root, &["move", from, to, how]);
            assert_eq!(answer.code, Some(1), "{from} {how}: {}", answer.out);
            assert!(answer.err.contains("when a Go file moves"), "{from}: {}", answer.err);
        }
    }
    assert!(root.join("app/save.go").exists() && !root.join("api").exists());
}

#[test]
fn files_of_go_are_not_edited() {
    let (_folder, root) = GO.project(true);
    let before = fs::read_to_string(root.join("app/save.go")).unwrap();
    let answer = codemap(&root, &["rename", "OnlyGo", "x", "--yes"]);
    assert_eq!(answer.code, Some(1), "{}", answer.out);
    let said = format!("{}{}", answer.out, answer.err);
    assert!(said.contains("codemap doesn't edit Go files yet"), "{said}");
    assert_eq!(fs::read_to_string(root.join("app/save.go")).unwrap(), before);
}
