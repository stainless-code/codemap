//! What an update of a package reaches: `affected` on a lock file or a
//! `package.json`.

use std::fs;

use serde_json::{Value, json};

use crate::repository::{Answer, Project};

const MANIFEST: &str = r#"{
  "name": "shop",
  "scripts": { "build": "bundler src", "test": "runner" },
  "dependencies": { "cart": "^1.0.0", "money": "^1.0.0", "silent": "1" },
  "devDependencies": { "bundler": "1" }
}"#;

/// `cart` needs `deep`, and `money` nothing.
fn lock(versions: &[(&str, &str)]) -> String {
    let version = |name: &str| {
        versions.iter().find(|(one, _)| *one == name).map_or("1.0.0", |(_, version)| version)
    };
    let mut packages = json!({ "": serde_json::from_str::<Value>(MANIFEST).unwrap() });
    for name in ["bundler", "cart", "deep", "money", "silent"] {
        let needs = if name == "cart" { json!({ "deep": "^1" }) } else { json!({}) };
        let package = json!({ "version": version(name), "dependencies": needs });
        packages[format!("node_modules/{name}")] = package;
    }
    json!({ "lockfileVersion": 3, "packages": packages }).to_string()
}

fn project() -> Project {
    Project::new(&[
        ("package.json", MANIFEST),
        ("package-lock.json", &lock(&[])),
        ("src/cart.ts", "import { sum } from \"cart/sum\";\nexport const total = sum;\n"),
        ("src/shop.ts", "export { total } from \"./cart\";\n"),
        ("src/shop.test.ts", "import { total } from \"./shop\";\nit(\"sums\", () => total);\n"),
        ("src/money.test.ts", "import { euro } from \"money\";\nit(\"counts\", () => euro);\n"),
        ("src/other.test.ts", "it(\"is alone\", () => 1);\n"),
    ])
}

#[track_caller]
fn has(answer: &Answer, parts: &[&str]) {
    for part in parts {
        assert!(answer.notes.contains(part), "no {part:?} in\n{}", answer.notes);
    }
}

#[track_caller]
fn ends(project: &Project, args: &[&str], end: &str) {
    let answer = project.codemap(&[&["affected"], args, &["--json", "--with-summary"]].concat());
    let end = format!("\"terminated_by\":\"{end}\"");
    assert!(answer.out.contains(&end), "no {end} in {}", answer.out);
}

#[test]
fn an_update_reaches_the_tests_behind_its_imports() {
    let project = project();
    project.write(&[("package-lock.json", &lock(&[("money", "1.1.0")]))]);
    for args in [&["package-lock.json"][..], &[]] {
        let answer = project.codemap(&[&["affected"], args].concat());
        assert_eq!(answer.out, "src/money.test.ts\t(depth 1)\n");
        has(
            &answer,
            &[
                "`money` 1.0.0 → 1.1.0",
                "changes 1 package compared with HEAD",
                "1 test file imports it",
            ],
        );
        ends(&project, args, "exhausted");
    }
}

#[test]
fn a_package_counts_for_the_one_that_needs_it() {
    let project = project();
    project.write(&[("package-lock.json", &lock(&[("deep", "1.0.1")]))]);
    let answer = project.codemap(&["affected", "package-lock.json"]);
    assert_eq!(answer.out, "src/shop.test.ts\t(depth 3)\n");
    has(&answer, &["`cart` through deep 1.0.0 → 1.0.1"]);
    let json = project.codemap(&["affected", "--json", "--with-summary"]).out;
    let update = r#""package_updates":[{"package":"cart","folder":".","before":"1.0.0","after":"1.0.0","through":["deep 1.0.0 → 1.0.1"],"import_files":1}]"#;
    assert!(json.contains(update), "{json}");
}

#[test]
fn what_nobody_can_know_leaves_the_answer_open() {
    let project = project();
    for (name, parts) in [
        (
            "bundler",
            [
                "`bundler` is also named without an import, for example in package.json:3",
                "run all tests if it is one",
            ],
        ),
        ("silent", ["imports or names `silent`", "Types and plugins"]),
    ] {
        project.write(&[("package-lock.json", &lock(&[(name, "2.0.0")]))]);
        has(&project.codemap(&["affected", "package-lock.json"]), &parts);
        ends(&project, &["package-lock.json"], "unresolved");
    }
}

#[test]
fn a_lock_file_that_cannot_be_read_is_never_no_test() {
    let project = project();
    project.write(&[("bun.lockb", "binary"), ("web/yarn.lock", "# yarn lockfile v1\n")]);
    project.write(&[("api/uv.lock", "version = 1\n")]);
    for (path, reason) in [
        ("bun.lockb", "only Bun reads"),
        ("web/yarn.lock", "no older version"),
        ("api/uv.lock", "doesn't read this kind of lock file yet"),
    ] {
        let answer = project.codemap(&["affected", path]);
        has(&answer, &["can't tell which packages", reason, "run all tests"]);
        assert!(!answer.notes.contains("No test file"), "{}", answer.notes);
        ends(&project, &[path], "unresolved");
    }
    fs::remove_file(project.root.join("package-lock.json")).unwrap();
    has(&project.codemap(&["affected", "package-lock.json"]), &["it is gone", "run all tests"]);
}

#[test]
fn the_same_packages_change_nothing() {
    let project = project();
    project.write(&[("package-lock.json", &format!("{}\n", lock(&[])))]);
    let answer = project.codemap(&["affected"]);
    has(&answer, &["brings the same packages as in HEAD"]);
    ends(&project, &[], "exhausted");
}

/// With a clean checkout, somebody asks about the last update.
#[test]
fn it_is_compared_with_the_commit_before() {
    let project = project();
    project.write(&[("package-lock.json", &lock(&[("money", "1.1.0")]))]);
    project.commit();
    project.write(&[("src/new.ts", "export {};\n")]);
    project.commit();
    assert_eq!(project.affected(&["package-lock.json"]), ["src/money.test.ts"]);
    assert_eq!(project.affected(&["--changed-since", "HEAD~2"]), ["src/money.test.ts"]);
    let nothing: [&str; 0] = [];
    assert_eq!(project.affected(&["--changed-since", "HEAD~1"]), nothing);
}

/// Each folder can have a package in its own version.
#[test]
fn the_nearest_manifest_decides_who_gets_an_update() {
    let manifest = r#"{ "dependencies": { "money": "^1.0.0" } }"#;
    let lock = |version: &str| {
        format!(
            "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      money:\n        specifier: ^1.0.0\n        version: 1.0.0\n\n  packages/app:\n    dependencies:\n      money:\n        specifier: ^1.0.0\n        version: {version}\n\npackages:\n\n  money@1.0.0: {{}}\n\n  money@{version}: {{}}\n\nsnapshots:\n\n  money@1.0.0: {{}}\n\n  money@{version}: {{}}\n"
        )
    };
    let test = "import \"money\";\nit(\"counts\", () => 1);\n";
    let project = Project::new(&[
        ("package.json", manifest),
        ("packages/app/package.json", manifest),
        ("pnpm-lock.yaml", &lock("1.0.1")),
        ("a.test.ts", test),
        ("packages/app/src/b.test.ts", test),
    ]);
    project.write(&[("pnpm-lock.yaml", &lock("1.2.0"))]);
    assert_eq!(project.affected(&[]), ["packages/app/src/b.test.ts"]);
}

#[test]
fn a_changed_manifest_counts_too() {
    let project = project();
    project
        .write(&[("package.json", &MANIFEST.replace(r#""money": "^1.0.0""#, r#""money": "2""#))]);
    let answer = project.codemap(&["affected", "package.json"]);
    assert_eq!(answer.out, "src/money.test.ts\t(depth 1)\n");
    has(&answer, &["`money` ^1.0.0 → 2"]);

    project.write(&[("package.json", &MANIFEST.replace("bundler src", "bundler lib"))]);
    has(&project.codemap(&["affected", "package.json"]), &["another `scripts`"]);
    ends(&project, &["package.json"], "unresolved");
}

/// Before the update, somebody wants to know what it can break.
#[test]
fn a_package_can_be_asked_about_by_its_name() {
    let project = project();
    project.write(&[("src/other.test.ts", "it(\"has changed\", () => 2);\n")]);
    let answer = project.codemap(&["affected", "--package", "money"]);
    assert_eq!(answer.out, "src/money.test.ts\t(depth 1)\n");
    has(&answer, &["1 test file imports `money`"]);
    ends(&project, &["--package", "money"], "exhausted");

    let answer = project.codemap(&["affected", "--package", "deep"]);
    assert_eq!(answer.out, "src/shop.test.ts\t(depth 3)\n");
    has(&answer, &["`deep` comes with `cart`. 1 test file imports it"]);

    let both = project.affected(&["--package", "deep", "--package", "money"]);
    assert_eq!(both, ["src/money.test.ts", "src/shop.test.ts"]);
    let with_file = project.affected(&["--package", "money", "src/other.test.ts"]);
    assert_eq!(with_file, ["src/other.test.ts", "src/money.test.ts"]);
}

#[test]
fn a_package_that_the_project_does_not_have_is_refused() {
    let project = project();
    project.write(&[
        ("packages/ui/package.json", r#"{ "name": "@shop/ui", "main": "index.ts" }"#),
        ("packages/ui/index.ts", "export const ui = 1;\n"),
    ]);
    for (name, reason) in [
        ("moneys", "doesn't have a package `moneys`"),
        ("moneys", "Did you mean `money`?"),
        ("@shop/ui", "Name the files that changed in `packages/ui`"),
    ] {
        let answer = project.codemap(&["affected", "--package", name]);
        has(&answer, &[reason]);
        assert_eq!(answer.out, "");
    }
}

#[test]
fn who_needs_a_package_is_open_without_a_lock_file_to_read() {
    let project = project();
    fs::remove_file(project.root.join("package-lock.json")).unwrap();
    project.write(&[("bun.lockb", "binary")]);
    has(&project.codemap(&["affected", "--package", "money"]), &["can't read `bun.lockb`"]);
    ends(&project, &["--package", "money"], "unresolved");
    ends(&project, &["--package", "something"], "unresolved");
}

fn project_of_deno() -> Project {
    Project::new(&[
        ("deno.json", r#"{ "imports": { "money": "npm:money@1", "@/": "./src/" }, "fmt": {} }"#),
        (
            "src/money_test.ts",
            "import { euro } from \"money\";\nDeno.test(\"counts\", () => euro);\n",
        ),
        ("src/other_test.ts", "Deno.test(\"is alone\", () => {});\n"),
    ])
}

#[test]
fn an_import_of_deno_json_is_a_package() {
    let project = project_of_deno();
    let new =
        r#"{ "imports": { "money": "npm:money@2", "@/": "./src/" }, "fmt": { "lineWidth": 1 } }"#;
    project.write(&[("deno.json", new)]);
    let answer = project.codemap(&["affected", "deno.json"]);
    assert_eq!(answer.out, "src/money_test.ts\t(depth 1)\n");
    has(&answer, &["`money` npm:money@1 → npm:money@2"]);
    ends(&project, &["deno.json"], "exhausted");
    project.write(&[("deno.json", r#"{ "imports": { "money": "npm:money@1", "@/": "./lib/" } }"#)]);
    has(&project.codemap(&["affected", "deno.json"]), &["`deno.json` has another `imports` too"]);
}

#[test]
fn changes_lists_the_packages_of_deno_json() {
    let project = project_of_deno();
    project.write(&[(
        "deno.json",
        r#"{ "imports": { "silver": "jsr:@own/silver@1", "@/": "./src/" } }"#,
    )]);
    let json: Value = serde_json::from_str(&project.codemap(&["changes", "--json"]).out).unwrap();
    let packages = json["declared_packages"].as_array().unwrap();
    let names: Vec<_> = packages.iter().map(|package| &package["name"]).collect();
    assert_eq!(names, ["money", "silver"]);
    assert_eq!(packages[0]["undeclared_in"], json!(["src/money_test.ts"]));
    assert_eq!(packages[1]["package_files"][0]["file_path"], "deno.json");
}

#[test]
fn changes_names_the_packages_of_a_lock_file() {
    let project = project();
    project.write(&[("package-lock.json", &lock(&[("money", "1.1.0"), ("deep", "1.0.1")]))]);
    let text = project.codemap(&["changes"]).out;
    for part in [
        "1 file: 1 compared, 0 in tests, 0 not compared.",
        "- Updated packages `money 1.0.0 → 1.1.0`, `cart` through `deep 1.0.0 → 1.0.1`: imported by 1 file",
    ] {
        assert!(text.contains(part), "no {part:?} in\n{text}");
    }
    let facts: Value = serde_json::from_str(&project.codemap(&["changes", "--json"]).out).unwrap();
    let money = facts["package_updates"].as_array().unwrap().iter();
    let money = money.clone().find(|update| update["package"] == "money").unwrap();
    assert_eq!(money["after"], "1.1.0", "{money}");
    assert_eq!(money["import_files"], 1, "{money}");
}

/// Both files change, and the new package is in the list of `package.json`.
#[test]
fn a_new_package_is_listed_once() {
    let project = project();
    let (mut manifest, mut text): (Value, Value) =
        (serde_json::from_str(MANIFEST).unwrap(), serde_json::from_str(&lock(&[])).unwrap());
    manifest["dependencies"]["fresh"] = "1".into();
    text["packages"][""] = manifest.clone();
    text["packages"]["node_modules/fresh"] = json!({ "version": "1.0.0" });
    project.write(&[
        ("package.json", &manifest.to_string()),
        ("package-lock.json", &text.to_string()),
    ]);
    let text = project.codemap(&["changes"]).out;
    assert_eq!(text.matches("fresh").count(), 1, "{text}");
}

#[test]
fn a_lock_file_that_nobody_can_read_is_named() {
    let project = project();
    project.write(&[("package-lock.json", "<<<<<<< HEAD\n{}\n")]);
    let text = project.codemap(&["changes"]).out;
    let part = "Which packages `package-lock.json` changes: it has conflicts of a merge";
    assert!(text.contains(part), "no {part:?} in\n{text}");
}

/// A comment on a pull request shows it, and the names come from the change.
#[test]
fn a_version_is_no_markdown() {
    let project = project();
    project.write(&[("package-lock.json", &lock(&[("money", "1`\n# [a](https://b.c)")]))]);
    let text = project.codemap(&["changes"]).out;
    assert!(!text.contains("\n# [a]"), "{text}");
    assert!(text.contains("``money 1.0.0 → 1`"), "{text}");
}
