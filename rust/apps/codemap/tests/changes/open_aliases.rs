//! `changes` in a fresh checkout of a project whose aliases somebody writes later.

use serde_json::Value;

use crate::repository::Project;

fn project() -> Project {
    Project::new(&[
        ("tsconfig.json", r#"{ "extends": "./.svelte-kit/tsconfig.json" }"#),
        (
            "src/lib/api.ts",
            "export function api(a: number) {\n  return a;\n}\nexport const old = 1;\nexport const alone = 1;\n",
        ),
        ("src/page.ts", "import { api } from \"$lib/api\";\napi(1);\n"),
        ("src/other.ts", "import { old } from \"$lib/api\";\nold;\n"),
        ("src/near.ts", "import { alone } from \"./lib/api\";\nalone;\n"),
        ("src/page.test.ts", "import \"./page\";\ntest(\"page\", () => {});\n"),
    ])
}

#[test]
fn a_use_through_an_alias_is_possible() {
    let project = project();
    let text = "export function api(a: string) {\n  return a;\n}\nexport const alone = 2;\n";
    project.write(&[("src/lib/api.ts", text)]);
    let text = project.codemap(&["changes"]).out;
    for part in [
        "no certain use outside of tests found, may be used in 1 file through `$lib/api`, which leads to no file: `src/page.ts:1`",
        "**old**",
        "`src/other.ts:1`",
        "Imports that lead to no file and may mean a changed one, in 2 files",
    ] {
        assert!(
            text.contains(part) || text.contains(&part.replace("**old**", "**`old`**")),
            "no {part:?} in\n{text}"
        );
    }
    for part in
        ["no use outside of tests found", "no test reaches", "and no file outside this change used"]
    {
        assert!(!text.contains(part), "{part:?} in\n{text}");
    }
    let facts: Value = serde_json::from_str(&project.codemap(&["changes", "--json"]).out).unwrap();
    let api = facts["list"].as_array().unwrap().iter().find(|one| one["name"] == "api").unwrap();
    assert_eq!(api["possible_uses"]["through_unresolved"][0], "$lib/api");
    assert_eq!(api.get("nearest_test"), None);
}

#[test]
fn nothing_loses_its_last_use_while_an_alias_may_be_one() {
    let project = project();
    project.write(&[("src/near.ts", "export {};\n")]);
    let text = project.codemap(&["changes"]).out;
    assert!(!text.contains("Lost the last use"), "{text}");
    assert!(!text.contains("file `src/lib/api.ts`)"), "{text}");
}

/// A package that isn't installed is no alias.
#[test]
fn a_package_is_not_taken_for_an_alias() {
    let project = Project::new(&[
        ("package.json", r#"{ "dependencies": { "zod": "4" } }"#),
        ("src/zod.ts", "export const z = 1;\n"),
        ("src/a.ts", "import { z } from \"zod\";\nz;\n"),
    ]);
    project.write(&[("src/zod.ts", "export const z = 2;\n")]);
    let text = project.codemap(&["changes"]).out;
    assert!(text.contains("no use outside of tests found"), "{text}");
}
