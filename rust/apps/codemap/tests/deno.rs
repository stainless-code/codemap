//! A project of Deno has no `package.json`: its `deno.json` says which packages
//! there are and where imports lead.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};

use serde_json::Value;
use tempfile::TempDir;

struct Project {
    root: PathBuf,
    _folder: TempDir,
}

impl Project {
    fn with(files: &[(&str, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(folder.path()).unwrap();
        let project = Self { root, _folder: folder };
        project.write(".codemap/config.json", "{}");
        for (path, text) in files {
            project.write(path, text);
        }
        project
    }

    fn write(&self, path: &str, text: &str) {
        let path = self.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn run(&self, args: &[&str]) -> Output {
        let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
        command.current_dir(&self.root).env_remove("CODEMAP_STATE_DIR").args(args);
        command.output().unwrap()
    }

    fn say(&self, args: &[&str]) -> String {
        let output = self.run(args);
        String::from_utf8([output.stdout, output.stderr].concat()).unwrap()
    }

    fn rows(&self, sql: &str) -> Vec<Value> {
        let output = self.run(&["query", sql, "--json"]);
        serde_json::from_slice(&output.stdout).unwrap_or_else(|error| panic!("{error}: {output:?}"))
    }

    /// Where the import leads.
    fn target(&self, specifier: &str) -> Option<String> {
        let sql =
            format!("SELECT DISTINCT resolved_path AS t FROM imports WHERE source = '{specifier}'");
        let rows = self.rows(&sql);
        let [row] = rows.as_slice() else { panic!("{specifier}: {rows:?}") };
        row["t"].as_str().map(str::to_owned)
    }
}

/// The shape of denoland/std, with the ways to write an import that others use.
fn workspace() -> Project {
    Project::with(&[
        (
            "deno.jsonc",
            r##"{
              // Everything below is one workspace.
              "workspace": ["./assert", "./text", "./tools/*"],
              "imports": {
                "@own/assert": "jsr:@own/assert@^1.0.0",
                "text": "jsr:@own/text@1",
                "zod": "npm:zod@^3.0.0",
                "react": "https://esm.sh/react@19",
                "#lib/": "./lib/",
              },
            }"##,
        ),
        ("lib/b.ts", "export const b = 1;\n"),
        ("other/b.ts", "export const b = 2;\n"),
        (
            "assert/deno.jsonc",
            r#"{ "name": "@own/assert", "version": "1.0.3",
                 "exports": { ".": "./mod.ts", "./equals": "./equals.ts" } }"#,
        ),
        ("assert/mod.ts", "export * from \"./equals.ts\";\n"),
        ("assert/equals.ts", "export function equals() {}\n"),
        ("text/deno.json", r#"{ "name": "@own/text", "exports": "./trim.js" }"#),
        ("text/trim.js", "export function trim() {}\n"),
        (
            "text/trim_test.ts",
            "import { equals } from \"@own/assert/equals\";\nimport { trim } from \"./trim.js\";\n\
             Deno.test(\"trims\", () => equals(trim()));\n",
        ),
        ("tools/web/deno.json", r#"{ "imports": { "@/": "./src/", "zod": "npm:zod@4" } }"#),
        ("tools/web/src/a.ts", "export const a = 1;\n"),
        (
            "tools/web/main.ts",
            "import { a } from \"@/a.ts\";\nimport { b } from \"#lib/b.ts\";\n\
             import { equals } from \"@own/assert\";\nimport { trim } from \"text\";\n\
             import * as same from \"jsr:@own/text@1\";\nimport { z } from \"zod\";\n\
             import React from \"react\";\nequals(a, b, trim, same, z, React);\n",
        ),
    ])
}

#[test]
fn imports_lead_into_the_workspace() {
    let project = workspace();
    for (specifier, target) in [
        ("@own/assert", Some("assert/mod.ts")),
        ("@own/assert/equals", Some("assert/equals.ts")),
        ("text", Some("text/trim.js")),
        ("jsr:@own/text@1", Some("text/trim.js")),
        ("@/a.ts", Some("tools/web/src/a.ts")),
        ("#lib/b.ts", Some("lib/b.ts")),
        ("zod", None),
        ("react", None),
    ] {
        assert_eq!(project.target(specifier).as_deref(), target, "{specifier}");
    }
}

#[test]
fn a_change_reaches_the_tests_of_other_packages() {
    let project = workspace();
    let answer = project.say(&["affected", "assert/equals.ts"]);
    assert!(answer.contains("text/trim_test.ts"), "{answer}");
    assert!(!answer.contains("leads to no file"), "{answer}");
    let unused = project.say(&["query", "--recipe", "unimported-exports"]);
    assert!(!unused.contains("unsafe"), "{unused}");
}

/// Deno takes the version of a registry where the workspace has another one.
#[test]
fn a_range_that_the_workspace_does_not_meet_leads_out_of_it() {
    let project = Project::with(&[
        (
            "deno.json",
            r#"{ "workspace": ["./core"], "imports": { "@own/core": "jsr:@own/core@^1.0.0" } }"#,
        ),
        ("core/deno.json", r#"{ "name": "@own/core", "version": "2.0.0", "exports": "./mod.ts" }"#),
        ("core/mod.ts", "export const core = 2;\n"),
        ("main.ts", "import { core } from \"@own/core\";\ncore;\n"),
    ]);
    assert_eq!(project.target("@own/core"), None);
}

/// Only the config at the top of a project can link.
#[test]
fn a_linked_package_goes_before_the_published_one() {
    let project = Project::with(&[
        (
            "app/deno.json",
            r#"{ "links": ["../packages/*", "../../outside", "!../packages/old"],
                 "imports": { "@own/core": "jsr:@own/core@1", "@own/old": "jsr:@own/old@1" } }"#,
        ),
        ("packages/core/deno.json", r#"{ "name": "@own/core", "exports": "./mod.ts" }"#),
        ("packages/core/mod.ts", "export const core = 2;\n"),
        ("packages/old/deno.json", r#"{ "name": "@own/old", "exports": "./mod.ts" }"#),
        ("packages/old/mod.ts", "export const old = 2;\n"),
        ("app/main.ts", "import { core } from \"@own/core\";\nimport \"@own/old\";\ncore;\n"),
    ]);
    assert_eq!(project.target("@own/core").as_deref(), Some("packages/core/mod.ts"));
    assert_eq!(project.target("@own/old"), None);
}

#[test]
fn an_import_map_can_be_a_file_of_its_own() {
    let project = Project::with(&[
        ("deno.json", r#"{ "importMap": "./maps/imports.json" }"#),
        (
            "maps/imports.json",
            r#"{ "imports": { "app/": "../src/" }, "scopes": { "../old/": { "app/": "../old/src/" } } }"#,
        ),
        ("src/a.ts", "export const a = 1;\n"),
        ("old/src/b.ts", "export const b = 1;\n"),
        ("main.ts", "import { a } from \"app/a.ts\";\na;\n"),
        ("old/main.ts", "import { b } from \"app/b.ts\";\nb;\n"),
    ]);
    assert_eq!(project.target("app/a.ts").as_deref(), Some("src/a.ts"));
    assert_eq!(project.target("app/b.ts").as_deref(), Some("old/src/b.ts"));
    project.write("src2/a.ts", "export const a = 2;\n");
    project.write("maps/imports.json", r#"{ "imports": { "app/": "../src2/" } }"#);
    assert_eq!(project.target("app/a.ts").as_deref(), Some("src2/a.ts"));
    assert_eq!(project.target("app/b.ts"), None);
}

#[test]
fn a_change_of_the_config_resolves_again() {
    let project = workspace();
    assert_eq!(project.target("#lib/b.ts").as_deref(), Some("lib/b.ts"));
    let config = fs::read_to_string(project.root.join("deno.jsonc")).unwrap();
    project.write("deno.jsonc", &config.replace("./lib/", "./other/"));
    assert_eq!(project.target("#lib/b.ts").as_deref(), Some("other/b.ts"));
    // A new package.
    project.write("tools/new/deno.json", r#"{ "name": "@own/new", "exports": "./mod.ts" }"#);
    project.write("tools/new/mod.ts", "import { trim } from \"@own/text\";\ntrim();\n");
    project.write("text/new.ts", "import \"@own/new\";\n");
    assert_eq!(project.target("@own/new").as_deref(), Some("tools/new/mod.ts"));
    assert_eq!(project.target("@own/text").as_deref(), Some("text/trim.js"));
}

#[test]
fn a_moved_file_keeps_its_alias() {
    let project = workspace();
    project.say(&["move", "tools/web/src/a.ts", "tools/web/src/deep/a.ts", "--yes"]);
    let main = fs::read_to_string(project.root.join("tools/web/main.ts")).unwrap();
    assert!(main.starts_with("import { a } from \"@/deep/a.ts\";\n"), "{main}");
}

#[test]
fn packages_and_their_entries_are_known() {
    let project = workspace();
    let sql = "SELECT package_name || ' ' || subpath || ' ' || file_path AS entry
               FROM package_entries WHERE kind = 'export' ORDER BY 1";
    let entries: Vec<_> = project.rows(sql).iter().map(|row| row["entry"].to_string()).collect();
    assert_eq!(
        entries,
        [
            "\"@own/assert . assert/mod.ts\"",
            "\"@own/assert ./equals assert/equals.ts\"",
            "\"@own/text . text/trim.js\"",
        ]
    );
    let sql = "SELECT declared_in || ' ' || package || ' ' || version AS one
               FROM declared_packages WHERE declared_in LIKE 'tools/%'";
    assert_eq!(project.rows(sql)[0]["one"], "tools/web/deno.json zod npm:zod@4");
    let unreached = project.say(&["query", "--recipe", "unreached-files"]);
    assert!(!unreached.contains("assert/"), "{unreached}");
}

#[test]
fn tests_of_deno_have_names() {
    let project = Project::with(&[(
        "a_test.ts",
        "Deno.test(\"plain\", () => {});\n\
         Deno.test({ name: \"option\", ignore: true, fn() {} });\n\
         Deno.test(function named() {});\n\
         Deno.test({ only: true }, async function second() {});\n\
         Deno.test({ name: \"third\", permissions: {} }, () => {});\n\
         Deno.test.ignore(\"skipped\", () => {});\n\
         Deno.test.only(\"alone\", () => {});\n\
         Deno.test({ name: \"sometimes\", ignore: Deno.build.os === \"windows\", fn() {} });\n\
         Deno.bench(\"none\", () => {});\nother.test(\"none\", () => {});\n",
    )]);
    let sql = "SELECT name || ' ' || framework || ' ' || is_skipped || is_only AS test
               FROM test_suites ORDER BY line_start";
    let found: Vec<_> = project.rows(sql).iter().map(|row| row["test"].to_string()).collect();
    assert_eq!(
        found,
        [
            "\"plain deno 00\"",
            "\"option deno 10\"",
            "\"named deno 00\"",
            "\"second deno 01\"",
            "\"third deno 00\"",
            "\"skipped deno 10\"",
            "\"alone deno 01\"",
            "\"sometimes deno 00\"",
        ]
    );
}
