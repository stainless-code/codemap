//! `impact zod`: who uses a package.

use serde_json::Value;

use crate::repository::Project;

const MANIFEST: &str = r#"{ "name": "sample", "scripts": { "check": "tool-cli --all" },
  "dependencies": { "zod": "1.0.0", "express": "1.0.0", "tool-cli": "1.0.0", "mqtt": "1.0.0"} }"#;

fn project(files: &[(&str, &str)]) -> Project {
    Project::new(&[&[("package.json", MANIFEST)], files].concat())
}

/// `file name lines` of each row.
fn users(project: &Project, args: &[&str]) -> Vec<String> {
    let answer = project.codemap(&[&["impact", "--json"], args].concat()).out;
    let answer: Value = serde_json::from_str(&answer).unwrap();
    assert_eq!(answer["target"]["kind"], "package", "{answer}");
    let row = |row: &Value| {
        let name = row["name"].as_str().unwrap_or("-");
        let file = row["file_path"].as_str().unwrap();
        match row.get("call_lines") {
            Some(lines) => format!("{file} {name} {lines}"),
            None => format!("{file} {name}"),
        }
    };
    answer["matches"].as_array().unwrap().iter().map(row).collect()
}

#[test]
fn the_definitions_that_use_a_package_are_listed() {
    let project = project(&[
        (
            "src/a.ts",
            "import { z as zed, type Infer } from \"zod\";\nexport const User = zed.object();\nexport function read(a: Infer<typeof User>) {\n  zed.string();\n  return zed.any(a);\n}\nzed.config();\n",
        ),
        ("src/b.ts", "import \"zod/setup\";\n"),
        ("src/shadow.ts", "import { z } from \"zod\";\nexport const f = (z: number) => z;\n"),
        ("src/late.ts", "export async function late() {\n  await import(\"zod\");\n}\n"),
        ("src/types.ts", "export type Zod = typeof import(\"zod\");\n"),
        ("src/a.test.ts", "import { z } from \"zod\";\ntest(\"a\", () => { z.any(); });\n"),
        ("src/none.ts", "export const z = 1;\n"),
    ]);
    assert_eq!(
        users(&project, &["zod"]),
        [
            "src/a.ts User [2]",
            "src/a.ts read [3,4,5]",
            "src/a.ts <module> [7]",
            "src/late.ts late [2]",
            "src/types.ts Zod [1]",
            "src/b.ts -",
            "src/shadow.ts -",
            "src/a.test.ts <module> [2]",
        ]
    );
    assert_eq!(users(&project, &["zod", "--in", "src/late.ts"]), ["src/late.ts late [2]"]);
    let text = project.codemap(&["impact", "zod"]).out;
    for part in [
        "6 files import the package `zod` (1 with tests). 4 definitions in them use it.",
        "Uses it:\nsrc/a.ts\n  2 User: export const User = zed.object();\n",
        "  3 read: ",
        "(also lines 4, 5)",
        "Imported in:\nsrc/ b.ts, shadow.ts",
    ] {
        assert!(text.contains(part), "no {part:?} in\n{text}");
    }
}

#[test]
fn require_gives_a_package_a_name_too() {
    let project = project(&[(
        "src/server.js",
        "const express = require(\"express\");\nfunction start() {\n  return express();\n}\nmodule.exports = { start };\n",
    )]);
    assert_eq!(users(&project, &["express"]), ["src/server.js start [3]"]);
}

#[test]
fn another_thing_with_the_name_goes_first() {
    let project = project(&[
        ("src/a.ts", "import * as all from \"zod\";\nexport function zod() {\n  return all;\n}\n"),
        ("src/b.ts", "import { zod } from \"./a\";\nexport const two = () => zod();\n"),
    ]);
    let text = project.codemap(&["impact", "zod"]).out;
    assert!(text.contains("1 direct caller"), "{text}");
    assert!(text.contains("`zod` is a package too: `codemap impact npm:zod`"), "{text}");
    assert_eq!(users(&project, &["npm:zod"]), ["src/a.ts zod [3]"]);
}

#[test]
fn what_may_be_missing_is_named() {
    let project = project(&[
        ("src/z.ts", "export { z } from \"zod\";\n"),
        (
            "src/page.vue",
            "<script setup>\nimport { z } from \"zod\";\nz.any();\n</script>\n<template lang=\"pug\"></template>\n",
        ),
        ("src/load.ts", "export const load = () => loadPackage(\"mqtt\");\n"),
    ]);
    let text = project.codemap(&["impact", "zod"]).out;
    for part in [
        "src/z.ts passes names of `zod` on. Who imports them from there isn't in the list: `codemap impact src/z.ts`.",
        "Codemap reads only the imports of src/page.vue",
    ] {
        assert!(text.contains(part), "no {part:?} in\n{text}");
    }
    let answer = project.codemap(&["impact", "zod", "--json"]).out;
    assert!(answer.contains("\"terminated_by\":\"not_everything_checked\""), "{answer}");
    assert_eq!(users(&project, &["mqtt"]), ["src/load.ts -"]);
    // This manifest has no name.
    project.write(&[("packages/a/package.json", r#"{ "exports": "./a.js" }"#)]);
    let text = project.codemap(&["impact", "tool-cli"]).out;
    assert!(text.contains("No file imports the package `tool-cli`."), "{text}");
    assert!(text.contains("named without an import, in package.json"), "{text}");
    // The line of an import is no mention.
    let text = project.codemap(&["impact", "npm:zod"]).out;
    assert!(!text.contains("named without an import"), "{text}");
}

#[test]
fn a_name_that_is_no_package_gets_a_reason() {
    let project = project(&[
        ("packages/own/package.json", r#"{ "name": "@me/own", "exports": "./index.ts" }"#),
        ("packages/own/index.ts", "export const own = 1;\n"),
    ]);
    let refused = |args: &[&str]| project.codemap(&[&["impact"], args].concat()).notes;
    let unknown = refused(&["npm:zodd"]);
    assert!(unknown.contains("Did you mean `zod`?"), "{unknown}");
    let own = refused(&["@me/own"]);
    assert!(own.contains("such as `packages/own/index.ts`"), "{own}");
    project.write(&[("src/a.ts", "import { a } from \"@/a\";\na;\n")]);
    assert!(!project.codemap(&["impact", "@/a"]).out.contains("package"));
    assert!(refused(&["zod", "--direction", "down"]).contains("can't tell what `zod` uses"));
}
