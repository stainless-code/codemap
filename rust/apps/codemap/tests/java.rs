//! Java beside TypeScript: a preview behind the setting `moreLanguages`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

#[expect(dead_code, reason = "one promise needs the links between files")]
mod mixed;
#[expect(dead_code, reason = "other tests use the rest")]
mod project;

use std::fs;

use mixed::Mixed;
use project::codemap;

const JAVA: Mixed = Mixed {
    setting: "moreLanguages",
    name: "Java",
    ending: ".java",
    files: &[
        (
            "app/Save.java",
            "package app;\n\npublic class Save {\n  static int save(int x) {\n    return load(x);\n  }\n\n  static int load(int x) { return x; }\n\n  static int load(String x) { return 0; }\n\n  /** Lonely has no callers. */\n  public void onlyJava() {}\n}\n",
        ),
        (
            "app/Store.java",
            "package app;\n\nimport app.Save;\n\npublic class Store extends Base {\n  int put(int x) {\n    return Save.save(x);\n  }\n}\n",
        ),
        (
            "app/SaveTest.java",
            "package app;\n\nclass SaveTest {\n  @Test\n  void saves() { Save.save(2); }\n}\n",
        ),
        (
            "app/Broken.java",
            "package app;\n\nclass Broken {\n  int fine() {\n    return 1;\n  }\n\n  int broken(int a, Object @Nullable ... rest) {\n    return near(a);\n  }\n}\n",
        ),
    ],
};

#[test]
fn answers_about_typescript_stay_as_they_are() {
    JAVA.assert_that_answers_about_typescript_stay();
}

/// Without the setting, a file of Java is only text.
#[test]
fn the_setting_brings_the_symbols() {
    for (is_on, expected) in [(false, "0"), (true, "12")] {
        let (_folder, root) = JAVA.project(is_on);
        let sql = "SELECT count(*) AS n FROM symbols WHERE file_path LIKE 'app/%'";
        let answer = codemap(&root, &["query", "--json", sql]);
        assert_eq!(answer.out, format!("[{{\"n\":{expected}}}]\n"));
    }
}

#[test]
fn a_method_is_shown_and_found_around_a_hit() {
    let (_folder, root) = JAVA.project(true);
    let shown = codemap(&root, &["show", "Save.load"]).out;
    assert!(
        shown.contains("app/Save.java:8-8") && shown.contains("app/Save.java:10-10"),
        "{shown}"
    );
    let hit = codemap(&root, &["search", "save(x)", "--in", "app/Store.java"]).out;
    assert!(hit.contains("  put  6-8  in Store\n"), "{hit}");
    // A file that has changed since is read again.
    let store = root.join("app/Store.java");
    let text = fs::read_to_string(&store).unwrap();
    fs::write(&store, text.replace("import app.Save;", "import app.Save;\nimport app.Load;"))
        .unwrap();
    let hit = codemap(&root, &["search", "save(x)", "--in", "app/Store.java"]).out;
    assert!(hit.contains("  put  7-9  in Store\n"), "{hit}");
}

/// That something in the file can't be read would say little: the rest of it is right.
/// The grammar doesn't know `Object @Nullable ... rest`, which is valid Java.
#[test]
fn only_what_stands_at_an_unreadable_part_may_be_wrong() {
    let (_folder, root) = JAVA.project(true);
    let fine = codemap(&root, &["show", "fine"]).out;
    assert_eq!(fine, "app/Broken.java:4-6\n  int fine()\n");
    let broken = codemap(&root, &["show", "broken"]).out;
    assert!(broken.contains("(syntax error in line 8: this may be wrong)"), "{broken}");

    let hit = codemap(&root, &["search", "return 1", "--in", "app/Broken.java"]).out;
    assert!(hit.contains("  fine  4-6  in Broken\n"), "{hit}");
    let hit = codemap(&root, &["search", "near(a)"]).out;
    assert!(
        hit.contains("  broken  8-10  in Broken  (syntax error in line 8: may be wrong)\n"),
        "{hit}"
    );

    let list = "SELECT name, file_path, line_start FROM symbols WHERE name = ";
    let remark = "Codemap can't read a part of the code in or next to 1 of these definitions";
    for (name, is_near) in [("'fine'", false), ("'broken'", true)] {
        let answer = codemap(&root, &["query", "--json", &format!("{list}{name}")]);
        assert_eq!(answer.err.contains(remark), is_near, "{}", answer.err);
    }
}

/// An empty list would look like good news.
#[test]
fn what_needs_links_says_that_nobody_follows_them() {
    let (_folder, root) = JAVA.project(true);
    for question in [
        "impact save --in app/Save.java",
        "affected app/Save.java",
        "explore Store --in app/Store.java",
        "trace --from saves --to onlyJava",
        "query --recipe importers-of-file --params target=app/Save.java",
        "query --recipe type-descendants --params symbol_name=Base",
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
        assert!(!answer.out.contains(".java"), "{recipe}: {}", answer.out);
    }
}

/// The same name in another class is another method, so nobody knows which one is meant.
#[test]
fn calls_by_name_are_never_links() {
    let (_folder, root) = JAVA.project(true);
    let sql = "SELECT count(*) AS n FROM calls
               WHERE file_path LIKE '%.java' AND callee_symbol_id IS NOT NULL";
    assert_eq!(codemap(&root, &["query", "--json", sql]).out, "[{\"n\":0}]\n");
    let answer = codemap(&root, &["impact", "save", "--in", "app/Save.java"]).out;
    assert!(answer.contains("Only the name fits, may call something else:"), "{answer}");
}

#[test]
fn files_of_java_are_not_edited() {
    let (_folder, root) = JAVA.project(true);
    let before = fs::read_to_string(root.join("app/Save.java")).unwrap();
    let answer = codemap(&root, &["rename", "onlyJava", "x", "--yes"]);
    assert_eq!(answer.code, Some(1), "{}", answer.out);
    let said = format!("{}{}", answer.out, answer.err);
    assert!(said.contains("codemap doesn't edit Java files yet"), "{said}");
    assert_eq!(fs::read_to_string(root.join("app/Save.java")).unwrap(), before);
}
