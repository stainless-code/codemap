//! What `changes` says about Go.

use serde_json::Value;

use crate::repository::Project;

const BOX: &str = "package store\n\n// Box holds.\ntype Box struct {\n\tn    int\n\tname string\n}\n\ntype Filler interface{ Fill(n int) int }\n\nconst Max = 3\n\nfunc New(n int) *Box { return &Box{n: n} }\n\nfunc (b *Box) Fill(n int) int {\n\tb.n = n\n\treturn b.n\n}\n";
const MAIN: &str = "package main\n\nimport \"ex.com/a/store\"\n\nfunc main() {\n\tb := store.New(store.Max)\n\tb.Fill(2)\n\tb.Drop()\n}\n";
const NEW: &str = "func New(n int) *Box { return &Box{n: n} }\n";

fn project() -> Project {
    Project::new(&[
        (".codemap/config.json", "{ \"go\": true }"),
        ("go.mod", "module ex.com/a\n\ngo 1.22\n"),
        ("store/box.go", BOX),
        (
            "store/drop.go",
            "package store\n\nfunc (b *Box) Drop() { b.n = helper() }\n\nfunc (b *Box) small() {}\n",
        ),
        ("store/help.go", "package store\n\nfunc helper() int { return open() }\n"),
        ("store/open_unix.go", "package store\n\nfunc open() int { return 1 }\n"),
        ("store/open_windows.go", "package store\n\nfunc open() int { return 2 }\n"),
        ("main.go", MAIN),
    ])
}

fn text(project: &Project) -> String {
    project.codemap(&["changes", "--base", "HEAD"]).out
}

fn kinds(project: &Project) -> Vec<String> {
    let answer = project.codemap(&["changes", "--base", "HEAD", "--json"]).out;
    let facts: Value = serde_json::from_str(&answer).unwrap();
    let text = |value: &Value| value.as_str().unwrap().to_owned();
    let mut all: Vec<String> = facts["list"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| format!("{} {}", text(&one["change"]), text(&one["name"])))
        .collect();
    all.sort_unstable();
    all
}

#[test]
fn spacing_and_comments_change_nothing() {
    let project = project();
    let now = BOX.replace("n    int", "n int").replace("holds.", "holds it.").replace(
        "func New(n int) *Box { return &Box{n: n} }",
        "func New( n int ) *Box {return &Box{ n:n }} // new",
    );
    project.write(&[("store/box.go", &now)]);
    assert_eq!(kinds(&project), [""; 0]);
    assert!(text(&project).contains("1 file: 1 compared"));
}

#[test]
fn each_kind_of_declaration_is_compared() {
    let project = project();
    let now = BOX
        .replace("Max = 3", "Max = 4")
        .replace("New(n int)", "New(n, m int)")
        .replace("b.n = n\n", "b.n = n + 1\n")
        .replace("name string", "name []string");
    project.write(&[("store/box.go", &now)]);
    assert_eq!(kinds(&project), ["changed Box", "changed Box.Fill", "changed Max", "changed New"]);
    let text = text(&project);
    let expected = "**`New`** function `store/box.go:13`: changed, other signature; used in 1 unchanged file: `main.go:6`";
    assert!(text.contains(expected), "{text}");
}

#[test]
fn what_is_gone_names_who_uses_it() {
    let project = project();
    project.write(&[("store/box.go", &BOX.replace(NEW, "")), ("store/drop.go", "package store\n")]);
    let text = text(&project);
    for expected in [
        "**`New`** function `store/box.go:13`: removed; was used in 1 unchanged file: `main.go:6`",
        "**`Box.Drop`** method `store/drop.go:3`: removed; was used in 1 unchanged file: `main.go:8`",
    ] {
        assert!(text.contains(expected), "{expected}\n{text}");
    }
}

#[test]
fn a_function_can_move_within_its_package() {
    let project = project();
    project.write(&[
        ("store/box.go", &BOX.replace(NEW, "")),
        ("store/new.go", &format!("package store\n\n{NEW}")),
    ]);
    assert_eq!(kinds(&project), ["moved New"]);
    assert!(!text(&project).contains("no longer exported"));
}

#[test]
fn a_function_can_be_there_for_another_system() {
    let project = project();
    std::fs::remove_file(project.root.join("store/open_windows.go")).unwrap();
    let text = text(&project);
    let expected = "- `open` is removed from `store/open_windows.go`, but its package still has one in `store/open_unix.go:3`";
    assert!(text.contains(expected), "{text}");
    assert!(!text.contains("Lost the last"), "{text}");
}

#[test]
fn what_loses_its_last_use_is_named_also_in_its_package() {
    let project = project();
    project.write(&[
        (
            "store/drop.go",
            "package store\n\nfunc (b *Box) Drop() { b.n = 1 }\n\nfunc (b *Box) small() {}\n",
        ),
        ("main.go", &MAIN.replace("store.Max", "1").replace("\tb.Drop()\n", "")),
    ]);
    let text = text(&project);
    assert!(text.contains("`helper` `store/help.go:3`"), "{text}");
    assert!(text.contains("`Max` `store/box.go:11` (package export)"), "{text}");
    // An interface of somebody else can ask for an exported method.
    assert!(!text.contains("Lost the last use: `Box.Drop`"), "{text}");
}

#[test]
fn a_removed_method_that_an_interface_asks_for() {
    const JARS: &str = "package store\n\ntype Keeper interface {\n\tFill(n int) int\n\tDrop()\n}\n\ntype Dropper interface {\n\tDrop()\n\tHold()\n}\n";
    let project = project();
    project.write(&[("store/jars.go", JARS)]);
    project.commit();
    project.write(&[("store/drop.go", "package store\n")]);
    let removed = text(&project);
    let expected = "- `Box.Drop` is removed, but the interface `Keeper` in `store/jars.go:3` asks for it. An embedded type may still have it";
    assert!(removed.contains(expected), "{removed}");
    // `Box` never had `Hold`.
    assert!(!removed.contains("`Dropper`"), "{removed}");
    project.write(&[("store/jars.go", &JARS.replace("\tDrop()\n", ""))]);
    assert!(!text(&project).contains("asks for it"));
}
