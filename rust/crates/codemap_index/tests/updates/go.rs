//! Files of one package share their names, and nobody writes an import for them. A method
//! can stand in another file than its type.

use std::fs;

use codemap_index::Mode;

use super::{Project, WAYS, Way, each_at_once, open, run_update};
use crate::worktrees::git;

const SETTINGS: &str = r#"{"go":true,"clones":{"enabled":false}}"#;
const MODULE: (&str, &str) = ("go.mod", "module a.b/shop\n");
const STORE: &str = "package store\n\ntype Store struct{ Base }\n\ntype Base struct{}\n";
const USE: &str = "package main\n\nimport \"a.b/shop/store\"\n\n";

/// The files around the one that changes, and its texts. Each change moves the call of
/// `Save` or `Close` in `use.go`.
struct Case {
    name: &'static str,
    files: &'static [(&'static str, &'static str)],
    user: &'static str,
    path: &'static str,
    texts: [&'static str; 2],
}

const CASES: &[Case] = &[
    Case {
        name: "a method in a new file",
        files: &[("store/store.go", STORE)],
        user: "func f(s store.Store) { s.Save() }",
        path: "store/save.go",
        texts: ["", "package store\n\nfunc (s *Store) Save() {}\n"],
    },
    Case {
        name: "a method that hides the one of an embedded type",
        files: &[
            ("store/store.go", STORE),
            ("store/base.go", "package store\n\nfunc (b Base) Save() {}\n"),
        ],
        user: "func f(s store.Store) { s.Save() }",
        path: "store/save.go",
        texts: ["package store\n", "package store\n\nfunc (s Store) Save() {}\n"],
    },
    Case {
        name: "a type that nobody imports by its name",
        files: &[
            ("store/store.go", STORE),
            ("store/open.go", "package store\n\nfunc Open() *Store { return nil }\n"),
        ],
        user: "func f() { store.Open().Save() }",
        path: "store/save.go",
        texts: ["package store\n", "package store\n\nfunc (s *Store) Save() {}\n"],
    },
    Case {
        name: "the same, behind another package",
        files: &[
            ("store/store.go", "package store\n\nfunc Other() {}\n\ntype Store struct{}\n"),
            (
                "cart/cart.go",
                "package cart\n\nimport \"a.b/shop/store\"\n\ntype Cart struct{ S store.Store }\n",
            ),
        ],
        user: "import \"a.b/shop/cart\"\n\nfunc f(c cart.Cart) { store.Other(); c.S.Save() }",
        path: "store/save.go",
        texts: ["package store\n", "package store\n\nfunc (s *Store) Save() {}\n"],
    },
    Case {
        name: "a field with another type",
        files: &[(
            "store/store.go",
            "package store\n\ntype A struct{}\n\nfunc (a A) Save() {}\n\ntype B struct{}\n\nfunc (b B) Save() {}\n",
        )],
        user: "func f(h store.Holder) { h.It.Save() }",
        path: "store/holder.go",
        texts: [
            "package store\n\ntype Holder struct{ It A }\n",
            "package store\n\ntype Holder struct{ It B }\n",
        ],
    },
    Case {
        name: "a function with another result",
        files: &[
            (
                "store/store.go",
                "package store\n\ntype A struct{}\n\nfunc (a A) Save() {}\n\ntype B struct{}\n\nfunc (b B) Save() {}\n",
            ),
            ("store/shared.go", "package store\n\nvar Shared = open()\n"),
        ],
        user: "func f() { store.Shared.Save() }",
        path: "store/open.go",
        texts: [
            "package store\n\nfunc open() A { return A{} }\n",
            "package store\n\nfunc open() B { return B{} }\n",
        ],
    },
    Case {
        name: "an import that leads to another package",
        files: &[
            ("a/a.go", "package a\n\ntype It struct{}\n\nfunc (i It) Save() {}\n"),
            ("b/b.go", "package b\n\ntype It struct{}\n\nfunc (i It) Save() {}\n"),
            ("store/store.go", STORE),
        ],
        user: "func f(h store.Holder) { h.It.Save() }",
        path: "store/holder.go",
        texts: [
            "package store\n\nimport it \"a.b/shop/a\"\n\ntype Holder struct{ It it.It }\n",
            "package store\n\nimport it \"a.b/shop/b\"\n\ntype Holder struct{ It it.It }\n",
        ],
    },
    Case {
        name: "a file that belongs to another package",
        files: &[("store/store.go", STORE)],
        user: "func f(s store.Store) { s.Save() }",
        path: "store/save.go",
        texts: [
            "package other\n\nfunc (s *Store) Save() {}\n",
            "package store\n\nfunc (s *Store) Save() {}\n",
        ],
    },
    Case {
        name: "a name behind a dot import",
        files: &[("store/store.go", STORE)],
        user: "import . \"a.b/shop/store\"\n\nfunc f() { Save() }",
        path: "store/save.go",
        texts: ["package store\n", "package store\n\nfunc Save() {}\n"],
    },
    Case {
        name: "a dot import of two packages",
        files: &[("store/store.go", STORE), ("cart/cart.go", "package cart\n\nfunc Pay() {}\n")],
        user: "import (\n\t. \"a.b/shop/cart\"\n\t. \"a.b/shop/store\"\n)\n\nfunc f() { Pay(); Save() }",
        path: "cart/save.go",
        texts: ["", "package cart\n\nfunc Save() {}\n"],
    },
    Case {
        name: "the own package has the name of a dot import",
        files: &[("store/store.go", "package store\n\nfunc Save() {}\n")],
        user: "import . \"a.b/shop/store\"\n\nfunc f() { Save() }",
        path: "save.go",
        texts: ["package main\n", "package main\n\nfunc Save() {}\n"],
    },
];

const TARGET: &str =
    "SELECT coalesce(max(s.file_path || ' ' || coalesce(s.parent_name, '')), '') FROM calls c
    JOIN symbols s ON s.id = c.callee_symbol_id
    WHERE c.file_path = 'use.go' AND c.callee_name LIKE '%Save'";

#[test]
fn a_call_follows_what_changes_in_a_package() {
    let ways = CASES.iter().flat_map(|case| WAYS.map(|way| (case, way)));
    each_at_once(ways, |(case, way)| {
        let project = Project::with_settings(SETTINGS);
        let user = format!("{USE}{}\n", case.user);
        for (path, text) in case.files.iter().copied().chain([MODULE, ("use.go", &user)]) {
            project.write(path, text);
        }
        let [before, after] = case.texts;
        let mut targets = Vec::new();
        for text in [before, after, before] {
            if text.is_empty() {
                project.remove(case.path);
            } else {
                project.write(case.path, text);
            }
            match way {
                Way::Update => project.run(Way::Update),
                Way::Files => project.update(&[case.path]),
            }
            if targets.is_empty() {
                project.run(Way::Update);
            }
            project.assert_is_like_new(case.name);
            targets.push(open(&project.new).query_row(TARGET, [], |row| row.get(0)).unwrap());
        }
        let [first, second, third]: [String; 3] = targets.try_into().unwrap();
        assert_ne!(first, second, "{}", case.name);
        assert_eq!(first, third, "{}", case.name);
    });
}

/// Git names the manifests of a project in another way than a look at all folders does.
#[test]
fn an_update_beside_git_needs_no_new_index() {
    let project = Project::with_settings(SETTINGS);
    project.write(MODULE.0, MODULE.1);
    project.write("tools/go.mod", "module a.b/tools\n");
    project.write("go.work", "use .\nuse ./tools\n");
    project.write("main.go", "package main\n");
    git(&project.root, &["init", "-q"]);
    git(&project.root, &["add", "-A"]);
    git(&project.root, &["commit", "-q", "-m", "one"]);
    project.run(Way::Update);
    fs::write(project.root.join("main.go"), "package main\n\nfunc main() {}\n").unwrap();
    let mut said = String::new();
    run_update(&project.updated, false, &mut |line| said.extend([format!("{line:?}\n")])).unwrap();
    assert!(said.contains(&Mode::Incremental.to_string()), "{said}");
}

/// One that isn't there would look changed with each question.
#[test]
fn only_folders_that_are_there_are_remembered() {
    let project = Project::with_settings(SETTINGS);
    project.write(MODULE.0, MODULE.1);
    project.write("store/store.go", "package store\n");
    let user = "package main\n\nimport \"a.b/shop/store/gone\"\n\nfunc f() { gone.Run() }\n";
    project.write("main.go", user);
    project.run(Way::Update);
    let sql = "SELECT value FROM meta WHERE key = 'import_folders'";
    let folders: String = project.ask(sql);
    let folders: Vec<[String; 3]> = serde_json::from_str(&folders).unwrap();
    let names: Vec<&str> = folders.iter().map(|[folder, ..]| folder.as_str()).collect();
    assert_eq!(names, ["store"]);
    // And the package is found once it is there.
    project.write("store/gone/gone.go", "package gone\n\nfunc Run() {}\n");
    project.run(Way::Update);
    project.assert_is_like_new("the package is there");
    let found: String = project.ask("SELECT coalesce(max(to_path), '') FROM dependencies");
    assert_eq!(found, "store/gone/gone.go");
}

/// Two files for two systems declare the same. Which one counts goes by the paths, not by
/// the file that has just been edited.
#[test]
fn of_two_files_for_two_systems_the_first_one_counts() {
    let on = |text: &str| {
        format!(
            "package store\n\ntype Base struct{{}}\n\nfunc (b Base) Save() {{}}\n\ntype Store struct{{ Base }}\n\n{text}"
        )
    };
    let calls = "func Open() Store { return Store{} }\n\nfunc run(s Store) { s.Base.Save(); s.Save(); Open().Save() }\n";
    let project = Project::with_settings(SETTINGS);
    project.write(MODULE.0, MODULE.1);
    project.write(
        "use.go",
        &format!("{USE}func f(s store.Store) {{ s.Save(); store.Open().Save() }}\n"),
    );
    project
        .write("store/near.go", "package store\n\nfunc near(s Store) { s.Base.Save(); Open() }\n");
    // In a small project, an update loads all files in their order.
    for number in 0..30 {
        project.write(&format!("other/other{number}.go"), "package other\n");
    }
    for system in ["darwin", "linux", "windows"] {
        project.write(&format!("store/open_{system}.go"), &on(calls));
    }
    project.run(Way::Update);
    for (number, system) in ["windows", "linux", "windows", "darwin"].iter().enumerate() {
        let path = format!("store/open_{system}.go");
        project
            .write(&path, &on(&format!("{calls}\nfunc added{number}(s Store) {{ s.Save() }}\n")));
        project.update(&[&path]);
        project.assert_is_like_new(&format!("{path}, {number}"));
    }
}
