//! What the lists of unused TypeScript say about each thing: that nothing uses
//! it, or why something may.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod project;

use std::fs;
use std::path::{Path, PathBuf};

use project::codemap;
use serde_json::{Map, Value, json};
use tempfile::TempDir;

fn project(files: &Value) -> (TempDir, PathBuf) {
    let (folder, top) = project::make(true);
    let step: project::Step = serde_json::from_value(json!({ "write": files })).unwrap();
    step.apply(&top);
    assert_eq!(codemap(&top, &["--full"]).code, Some(0));
    (folder, top)
}

/// `columns` of each row in one text, sorted.
fn list(root: &Path, recipe: &str, params: &str, columns: &[&str]) -> Vec<String> {
    let mut args = vec!["query", "--json", "--recipe", recipe];
    if !params.is_empty() {
        args.extend(["--params", params]);
    }
    let answer = codemap(root, &args);
    let rows: Vec<Map<String, Value>> = serde_json::from_str(&answer.out).unwrap();
    let text = |value: &Value| value.as_str().map_or_else(|| "-".to_owned(), str::to_owned);
    let mut lines: Vec<String> = rows
        .iter()
        .map(|row| columns.iter().map(|column| text(&row[*column])).collect::<Vec<_>>().join(" "))
        .collect();
    lines.sort_unstable();
    lines
}

const WORDS: [&str; 5] = ["file_path", "name", "used", "why", "seen_at"];

fn exports_and_functions() -> Value {
    json!({
        "package.json": r#"{"name":"shop","private":true,"workspaces":["lib","own"]}"#,
        "lib/package.json": r#"{"name":"@shop/lib","version":"1.0.0","files":["*"],"exports":"./index.ts"}"#,
        "lib/index.ts": "export { offered } from \"./offered\";\n",
        "lib/offered.ts": "export function offered() {}\nexport function kept() {}\n",
        "own/package.json": r#"{"name":"@shop/own","private":true,"exports":"./index.ts"}"#,
        "own/index.ts": "export function mine() {}\nexport function taken() {}\n",
        "src/main.test.ts": "import { test } from \"vitest\";\nimport \"./app\";\ntest(\"a\", () => {});\n",
        "src/app.ts": "\
import { used, type Used } from \"./parts\";
import * as whole from \"./whole\";
import \"./old\";
import { lost } from \"~/gone/moved\";
import App from \"./App.vue\";
import { taken } from \"@shop/own\";
used(taken, whole, lost, App) as Used;
export const page = (name: string) => import(`./pages/${name}.ts`);
page(\"a\");
",
        "src/parts.ts": "\
export type Used = 1;
export function used(...all: unknown[]) { own(); return all; }
export function own() {}
export function never() {}
export default function parts() {}
",
        "src/whole.ts": "export function handed() {}\nexport type Shape = 1;\n",
        "src/old.ts": "export function save() {}\n",
        "src/other.ts": "export function save() {}\nsave();\n",
        "src/pages/a.ts": "export function start() {}\n",
        "src/App.vue": "<script setup>\nimport * as helpers from \"./helpers\";\n</script>\n<template lang=\"pug\">{{ helpers.show() }}</template>\n",
        "src/helpers.ts": "export function show() {}\n",
        "src/packages/gone/moved.ts": "export function lost() {}\n",
        "migrations/one.ts": "export { down } from \"./steps\";\nexport function up() {}\n",
        "migrations/steps.ts": "export function down() {}\n",
    })
}

#[test]
fn every_export_has_a_word_for_how_sure_it_is() {
    let (_folder, root) = project(&exports_and_functions());
    let certain = [
        "lib/offered.ts kept no no_use_found -",
        "own/index.ts mine no no_use_found -",
        "src/app.ts page in_own_file only_in_own_file src/app.ts:9",
        "src/old.ts save no no_use_found -",
        "src/parts.ts default no no_use_found -",
        "src/parts.ts never no no_use_found -",
        "src/parts.ts own in_own_file only_in_own_file src/parts.ts:2",
        "src/whole.ts Shape no no_use_found -",
    ];
    assert_eq!(list(&root, "unimported-exports", "", &WORDS), certain);

    let mut all: Vec<String> = certain.map(str::to_owned).to_vec();
    all.extend(
        [
            "lib/index.ts offered unknown called_from_outside -",
            "lib/offered.ts offered unknown called_from_outside -",
            "migrations/one.ts down possibly file_not_imported -",
            "migrations/one.ts up possibly file_not_imported -",
            "migrations/steps.ts down possibly passed_on migrations/one.ts:1",
            "src/helpers.ts show unknown not_followed src/App.vue:2",
            "src/other.ts save possibly file_not_imported -",
            "src/packages/gone/moved.ts lost possibly import_leads_nowhere src/app.ts:4",
            "src/pages/a.ts start unknown loaded_by_computed_name src/app.ts:8",
            "src/whole.ts handed unknown handed_on src/app.ts:7",
        ]
        .map(str::to_owned),
    );
    all.sort_unstable();
    assert_eq!(list(&root, "unimported-exports", "include_uncertain=1", &WORDS), all);
}

#[test]
fn a_function_is_not_used_because_another_one_has_its_name() {
    let (_folder, root) = project(&exports_and_functions());
    let functions = |params| list(&root, "exported-functions-without-callers", params, &WORDS);
    let certain = [
        "lib/offered.ts kept no no_use_found -",
        "own/index.ts mine no no_use_found -",
        "src/old.ts save no no_use_found -",
        "src/parts.ts never no no_use_found -",
        "src/parts.ts parts no no_use_found -",
    ];
    assert_eq!(functions(""), certain);
    let exports = list(&root, "unimported-exports", "include_uncertain=1", &WORDS);
    let of_functions = functions("include_uncertain=1");
    // Both lists say the same about the same thing.
    for line in of_functions.iter().filter(|line| !line.starts_with("src/parts.ts parts")) {
        assert!(exports.contains(line), "{line}\n{exports:#?}");
    }
    assert_eq!(of_functions.len(), 12, "{of_functions:#?}");
}

#[test]
fn a_file_with_its_path_in_a_string_may_be_loaded() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"scripts":{"build":"node scripts/build.ts"}}"#,
        "src/main.test.ts": "\
import { test } from \"vitest\";
test(\"a\", () => {
  new Worker(new URL(\"./worker.ts\", import.meta.url));
  editFile(\"src/edited.ts\");
});
",
        "scripts/build.ts": "",
        "src/worker.ts": "",
        "src/edited.ts": "import \"./behind\";\n",
        "src/behind.ts": "",
        "src/dead.ts": "",
        "docs/api.md": "import List from \"./List\";\n\n<List />\n\n```ts\nimport Old from \"./Old\";\n```\n",
        "docs/List.jsx": "",
        "docs/Old.jsx": "",
    }));
    let columns = ["file_path", "used", "why", "seen_at"];
    assert_eq!(
        list(&root, "unreached-files", "", &columns),
        ["docs/Old.jsx no no_use_found -", "src/dead.ts no no_use_found -",]
    );
    assert_eq!(
        list(&root, "unreached-files", "include_uncertain=1", &columns),
        [
            "docs/Old.jsx no no_use_found -",
            "src/behind.ts possibly named_in_text src/main.test.ts:4",
            "src/dead.ts no no_use_found -",
            "src/edited.ts possibly named_in_text src/main.test.ts:4",
        ]
    );
}

#[test]
fn the_answer_says_what_it_left_out() {
    let (_folder, root) = project(&exports_and_functions());
    let ask = |args: &[&str]| {
        codemap(&root, &[&["query", "--recipe", "unimported-exports"], args].concat())
    };
    let answer = ask(&["--summary", "--json"]);
    let found: Value = serde_json::from_str(&answer.out).unwrap();
    assert_eq!(found["count"], 8);
    assert_eq!(found["left_out"]["count"], 10);
    assert_eq!(found["left_out"]["why"]["file_not_imported"], 3);
    let said = ask(&[]).err;
    let first = "Nobody seems to import 8 exports. 2 of them are used in their own file: only their `export` can go. 10 more may be used in a way that codemap can't follow: ";
    assert!(said.starts_with(first), "{said}");
    assert!(said.contains("`include_uncertain=1` lists them."), "{said}");

    let cut = ask(&["--params", "row_limit=2", "--json"]);
    assert_eq!(serde_json::from_str::<Vec<Value>>(&cut.out).unwrap().len(), 2);
    assert!(cut.err.contains("unimported-exports shows 2 of 8 rows."), "{}", cut.err);
}

/// Without its `export`, the file that passes it on breaks. That file comes first.
#[test]
fn an_export_that_another_file_names_never_looks_unused() {
    let user = "import { test } from \"vitest\";\nimport \"./outer\";\nimport \"./inner\";\nimport \"./code\";\ntest(\"a\", () => {});\n";
    let forms = [
        ("export { x } from \"./inner\";\n", "x", "x"),
        ("import { x } from \"./inner\";\nexport { x };\n", "x", "x"),
        ("export { x as y } from \"./inner\";\n", "y", "x"),
        ("import { x as z } from \"./inner\";\nexport { z as y };\n", "y", "x"),
        ("export { x as default } from \"./inner\";\n", "default", "x"),
    ];
    let inner = [
        "export { x } from \"./code\";\n",
        "import { x } from \"./code\";\nexport { x };\n",
        "export * from \"./code\";\n",
    ];
    for (outer, outer_name, name) in forms {
        for inner in inner {
            let (_folder, root) = project(&json!({
                "a.test.ts": user, "outer.ts": outer, "inner.ts": inner,
                "code.ts": "export const x = 1;\n",
            }));
            let certain = [format!("outer.ts {outer_name} no no_use_found -")];
            let case = format!("{outer}{inner}");
            assert_eq!(list(&root, "unimported-exports", "", &WORDS), certain, "{case}");
            let all = list(&root, "unimported-exports", "include_uncertain=1", &WORDS);
            let passed = format!("code.ts {name} possibly passed_on ");
            assert!(all.iter().any(|row| row.starts_with(&passed)), "{case}{all:#?}");
        }
    }
    // Here it is read, so the import counts as any other.
    let (_folder, root) = project(&json!({
        "a.test.ts": user,
        "outer.ts": "import x from \"./code\";\nexport default x;\n",
        "inner.ts": "",
        "code.ts": "const x = 1;\nexport default x;\n",
    }));
    let all = list(&root, "unimported-exports", "include_uncertain=1", &WORDS);
    assert_eq!(all, ["outer.ts default no no_use_found -"]);
}

/// `prepare` is only in one file, but the code asks for it by name.
#[test]
fn a_name_that_the_code_takes_from_an_open_load_is_possibly_used() {
    let (_folder, root) = project(&json!({
        "setup.test.ts": "\
import { test } from \"vitest\";
import \"./serve\";
test(\"a\", async () => {
  const loaded = await import(process.argv[2]);
  loaded.prepare?.();
});
",
        "serve.ts": "export function prepare() {}\nexport function idle() {}\n",
    }));
    for recipe in ["unimported-exports", "exported-functions-without-callers"] {
        assert_eq!(
            list(&root, recipe, "include_uncertain=1", &WORDS),
            [
                "serve.ts idle no no_use_found -",
                "serve.ts prepare possibly loaded_by_computed_name setup.test.ts:4",
            ]
        );
    }
}

#[test]
fn a_test_tool_an_alias_and_a_namespace_leave_a_doubt() {
    let (_folder, root) = project(&json!({
        "pages/app.test.ts": "\
import { test } from \"vitest\";
import { Card } from \"@site/src/parts/Card\";
import { Shapes } from \"../shapes\";
import \"../tools/pack\";
import \"../src/parts/Card\";
test(\"a\", () => { use(Card, Shapes); });
import(\"../barrel\").then((all) => all.Shapes.draw());
",
        "src/parts/Card.ts": "export function Card() {}\nexport function idle() {}\n",
        "barrel.ts": "export * from \"./shapes\";\n",
        "shapes.ts": "export namespace Shapes { export function draw() {} }\n",
        "tools/pack.ts": "export function setup() {}\n",
    }));
    assert_eq!(
        list(&root, "exported-functions-without-callers", "include_uncertain=1", &WORDS),
        [
            "shapes.ts draw possibly called_on_unknown_object pages/app.test.ts:7",
            "src/parts/Card.ts Card possibly import_leads_nowhere pages/app.test.ts:2",
            "src/parts/Card.ts idle no no_use_found -",
            "tools/pack.ts setup possibly called_by_test_tool -",
        ]
    );
    assert_eq!(
        list(&root, "unimported-exports", "include_uncertain=1", &WORDS),
        [
            "src/parts/Card.ts Card possibly import_leads_nowhere pages/app.test.ts:2",
            "src/parts/Card.ts idle no no_use_found -",
            "tools/pack.ts setup possibly called_by_test_tool -",
        ]
    );
}

#[test]
fn a_module_that_a_public_package_offers_as_an_object_has_names_for_others() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"lib","exports":"./index.ts"}"#,
        "index.ts": "export { tree } from \"./core\";\n",
        "core/index.ts": "import * as tree from \"./tree\";\nexport { tree };\n",
        "core/tree.ts": "export function build() {}\n",
    }));
    for recipe in ["unimported-exports", "exported-functions-without-callers"] {
        let all = list(&root, recipe, "include_uncertain=1", &WORDS);
        let build = "core/tree.ts build unknown called_from_outside -".to_owned();
        assert!(all.contains(&build), "{recipe} {all:?}");
        assert_eq!(list(&root, recipe, "", &WORDS), [""; 0]);
    }
}

/// `serve` in each `serve.ts` is there for something that knows the names.
#[test]
fn a_name_in_many_files_belongs_to_a_load_that_nobody_can_follow() {
    let mut files = json!({
        "setup.test.ts": "\
import { test } from \"vitest\";
import { port as a } from \"./a/serve\";
import { port as b } from \"./b/serve\";
import { port as c } from \"./c/serve\";
test(\"a\", async () => { (await import(process.argv[2])).serve(a, b, c); });
",
    });
    for folder in ["a", "b", "c"] {
        files[format!("{folder}/serve.ts")] =
            "export const port = 1;\nexport function serve() {}\n".into();
    }
    let (_folder, root) = project(&files);
    let place = "possibly loaded_by_computed_name setup.test.ts:5";
    let expected = ["a", "b", "c"].map(|folder| format!("{folder}/serve.ts serve {place}"));
    for recipe in ["unimported-exports", "exported-functions-without-callers"] {
        assert_eq!(list(&root, recipe, "include_uncertain=1", &WORDS), expected);
        let answer = codemap(&root, &["query", "--recipe", recipe]);
        let load = "One place loads a file by a path that only the running program knows, the first one is setup.test.ts:5.";
        assert!(answer.err.contains(load), "{}", answer.err);
    }
}

#[test]
fn what_may_be_a_script_or_is_broken_is_not_certain() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"dependencies":{"react-native":"1.0.0"}}"#,
        "src/main.test.ts": "import { test } from \"vitest\";\nimport \"./app\";\ntest(\"a\", () => {});\n",
        "src/app.ts": "import { Menu } from \"./Menu\";\nMenu();\n",
        "src/Menu.ts": "export function Menu() {}\n",
        "src/Menu.web.ts": "export function Menu() {}\nexport function idle() {}\n",
        "src/seed.ts": "import { run } from \"./run\";\nrun();\n",
        "src/run.ts": "export function run() {}\n",
        "src/broken.ts": "export function half() {}\nexport const = ;\n",
    }));
    let columns = ["file_path", "used", "why", "seen_at"];
    assert_eq!(
        list(&root, "unreached-files", "include_uncertain=1", &columns),
        [
            "src/broken.ts unknown syntax_error src/broken.ts:2",
            "src/run.ts possibly does_something_itself -",
            "src/seed.ts possibly does_something_itself -",
        ]
    );
    // `./Menu` also means `Menu.web.ts`.
    for recipe in ["unimported-exports", "exported-functions-without-callers"] {
        let certain = ["src/Menu.web.ts idle no no_use_found -"];
        assert_eq!(list(&root, recipe, "", &WORDS), certain, "{recipe}");
    }
}

/// Node runs no TypeScript below `node_modules`.
#[test]
fn a_package_that_nobody_can_install_offers_nothing_to_others() {
    let user = "import { test } from \"vitest\";\nimport { used } from \"@app/icons\";\ntest(\"a\", () => { used(); });\n";
    let unused = |package: &str, root: &str| {
        let (_folder, root) = project(&json!({
            "package.json": root,
            "icons/package.json": package,
            "icons/src/index.ts": "export function used() {}\nexport function idle() {}\n",
            "app.test.ts": user,
        }));
        list(&root, "unimported-exports", "", &["name"])
    };
    let workspace = r#"{"private":true,"workspaces":["icons"]}"#;
    let source = r#"{"name":"@app/icons","version":"0.0.1","exports":"./src/index.ts"}"#;
    assert_eq!(unused(source, workspace), ["idle"]);
    for for_others in [
        r#"{"name":"@app/icons","exports":"./src/index.ts","files":["src"]}"#,
        r#"{"name":"@app/icons","exports":"./src/index.ts","publishConfig":{"exports":"./dist/index.js"}}"#,
        r#"{"name":"@app/icons","exports":"./dist/index.js"}"#,
        r#"{"name":"@app/icons","exports":{"types":"./src/index.ts","default":"./dist/index.js"}}"#,
    ] {
        assert_eq!(unused(for_others, workspace), [""; 0], "{for_others}");
    }
    assert_eq!(unused(source, "{}"), [""; 0]);
}

/// Whoever deletes such a function has to take the import away, too.
#[test]
fn a_function_that_nobody_calls_may_still_be_imported() {
    let (_folder, root) = project(&json!({
        "a.test.ts": "import { test } from \"vitest\";\nimport { idle } from \"./b\";\nimport \"./c\";\ntest(\"a\", () => {});\n",
        "b.ts": "export function idle() {}\nexport function passed() {}\nexport function alone() {}\nexport default function main() {}\n",
        "c.ts": "export { passed, default as start } from \"./b\";\n",
    }));
    assert_eq!(
        list(&root, "exported-functions-without-callers", "", &WORDS),
        [
            "b.ts alone no no_use_found -",
            "b.ts idle no imported_not_called a.test.ts:2",
            "b.ts main no imported_not_called c.ts:1",
            "b.ts passed no imported_not_called c.ts:1",
        ]
    );
}

/// Whoever takes the namespace has its functions. And whoever takes a class to
/// decorate it needs the class, but not its `export`.
#[test]
fn a_namespace_and_a_decorator_hold_what_is_in_them() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shapes","version":"1.0.0","exports":"./index.ts"}"#,
        "index.ts": "export * from \"./external\";\nimport \"./resolvers\";\n",
        "external.ts": "export * from \"./util\";\n",
        "util.ts": "\
export namespace util {
  export const merge = (a: object, b: object) => ({ ...a, ...b });
  export namespace deep { export function copy() {} }
}
",
        "own.test.ts": "import { test } from \"vitest\";\nimport { inner } from \"./inner\";\ntest(inner.name, () => {});\n",
        "inner.ts": "export namespace inner {\n  export const name = \"a\";\n  export function dead() {}\n}\n",
        "resolvers.ts": "export * from \"./recipe\";\n",
        "recipe.ts": "import { Controller } from \"lib\";\n@Controller()\nexport class Recipe {}\nexport class Plain {}\n",
    }));
    let functions =
        list(&root, "exported-functions-without-callers", "include_uncertain=1", &WORDS);
    assert_eq!(
        functions,
        [
            "inner.ts dead no no_use_found -",
            "util.ts copy unknown called_from_outside -",
            "util.ts merge unknown called_from_outside -",
        ]
    );
    assert_eq!(
        list(&root, "unimported-exports", "file_path=recipe.ts", &WORDS),
        [
            "recipe.ts Plain no no_use_found -",
            "recipe.ts Recipe in_own_file only_in_own_file recipe.ts:2"
        ]
    );
}

/// Nobody imports `index.ts` of a package, others do, from its build.
#[test]
fn an_entry_that_is_a_build_offers_what_its_source_has() {
    let package = |name: &str, target: &str| {
        json!({ "name": name, "version": "1.0.0", "exports": { ".": target } }).to_string()
    };
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"all","private":true,"workspaces":["packages/*"]}"#,
        "packages/router/package.json": package("router", "./dist/production/index.d.ts"),
        "packages/router/index.ts": "export function offered() {}\n",
        "packages/runner/package.json": package("runner", "./dist/node/runner.js"),
        "packages/runner/src/runner/index.ts": "export function offered() {}\n",
        "packages/runner/src/other.ts": "export function dead() {}\n",
        "packages/lost/package.json": package("lost", "./dist/bundle.js"),
        "packages/lost/src/main.ts": "export function nobody_knows() {}\n",
        "a.test.ts": "import { test } from \"vitest\";\nimport \"./packages/router/index\";\nimport \"./packages/runner/src/runner\";\nimport \"./packages/runner/src/other\";\nimport \"./packages/lost/src/main\";\ntest(\"a\", () => {});\n",
    }));
    let outside = |file: &str| format!("{file} unknown called_from_outside");
    for recipe in ["unimported-exports", "exported-functions-without-callers"] {
        let words = &["file_path", "used", "why"];
        assert_eq!(
            list(&root, recipe, "include_uncertain=1", words),
            [
                outside("packages/lost/src/main.ts"),
                outside("packages/router/index.ts"),
                "packages/runner/src/other.ts no no_use_found".to_owned(),
                outside("packages/runner/src/runner/index.ts"),
            ],
            "{recipe}"
        );
    }
}

/// Both say that others get it: one publishes its folder, one the folder of its build.
#[test]
fn a_private_package_with_a_config_for_publishing_offers_its_entries() {
    let package = |more: &str| {
        format!(r#"{{"name":"client","private":true,"exports":{{"./old":"./src/old.ts"}}{more}}}"#)
    };
    let used = |more: &str| {
        let (_folder, root) = project(&json!({
            "package.json": package(more),
            "src/old.ts": "export const query = 1;\n",
            "a.test.ts": "import { test } from \"vitest\";\nimport \"./src/old\";\ntest(\"a\", () => {});\n",
        }));
        list(&root, "unimported-exports", "include_uncertain=1", &["name", "used", "why"])
    };
    assert_eq!(used(""), ["query no no_use_found"]);
    let published = r#","publishConfig":{"access":"public"}"#;
    assert_eq!(used(published), ["query unknown called_from_outside"]);
}

/// Another tool builds them, and only its own config says from what.
#[test]
fn a_package_that_names_no_entry_leaves_a_doubt() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"all","private":true}"#,
        "modules/store/package.json": r#"{"name":"store","version":"1.0.0"}"#,
        "modules/store/src/index.ts": "export { A } from \"./a\";\n",
        "modules/store/src/a.ts": "export const A = 1;\nexport const B = 1;\n",
        "modules/app/package.json": r#"{"name":"app","private":true}"#,
        "modules/app/src/index.ts": "export const C = 1;\n",
        "modules/rush/package.json": r#"{"name":"rush","main":"./lib-commonjs/index.js","types":"./dist/x.d.ts"}"#,
        "modules/rush/src/index.ts": "export const D = 1;\n",
        "a.test.ts": "import { test } from \"vitest\";\nimport \"./modules/store/src/index\";\nimport \"./modules/app/src/index\";\nimport \"./modules/rush/src/index\";\ntest(\"a\", () => {});\n",
    }));
    let rows = list(&root, "unimported-exports", "include_uncertain=1", &WORDS[..4]);
    assert_eq!(
        rows,
        [
            "modules/app/src/index.ts C no no_use_found",
            "modules/rush/src/index.ts D unknown called_from_outside",
            "modules/store/src/a.ts A possibly passed_on",
            "modules/store/src/a.ts B no no_use_found",
            "modules/store/src/index.ts A possibly called_from_outside",
        ]
    );
}

/// A question about files leaves the names out, because reading all scripts takes long.
#[test]
fn a_question_about_files_takes_no_names_from_the_next_one() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shop","private":true}"#,
        "src/presets.ts": "export const presets = [\"useCart\", \"../lib/all\"];\n",
        "src/cart.ts": "export function useCart() {}\n",
        "lib/all.ts": "export * from \"../src/cart\";\n",
    }));
    let files = "SELECT file_path FROM uncertain_uses WHERE name = '*'";
    let names = "SELECT file_path, name FROM uncertain_uses WHERE why = 'named_in_text'";
    let batch = json!({ "statements": [files, names, files] }).to_string();
    fs::write(root.join("batch.json"), batch).unwrap();
    let answer = codemap(&root, &["query", "batch", "--file", "batch.json"]);
    let answers: Value = serde_json::from_str(&answer.out).unwrap();
    assert_eq!(answers[1], json!([{ "file_path": "src/cart.ts", "name": "useCart" }]));
    assert_eq!(answers[0], json!([]));
    assert_eq!(answers[2], json!([]));
    let exports = list(&root, "unimported-exports", "include_uncertain=1", &WORDS);
    let row = "lib/all.ts * possibly loaded_by_computed_name src/presets.ts:1".to_owned();
    assert!(exports.contains(&row), "{exports:?}");
}

/// The folder of the file is known, so there is nothing to guess, not even in a test. In
/// other strings of a test, a path can be anything, but its tool loads what a config names.
#[test]
fn a_path_from_its_own_folder_means_one_file() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shop","private":true}"#,
        "spec/heap.spec.ts": "\
import { test } from \"vitest\";
import \"../src/all\";
const helpers = path.join(import.meta.dirname, 'lib', 'helpers.js');
// join(__dirname, \"lib/noted.js\")
const other = resolve(root, \"lib/other\");
test(\"a\", () => run(helpers, new URL(\"./worker.ts\", import.meta.url)));
",
        "spec/lib/helpers.js": "export function record() {}\nexport default function start() {}\n",
        "spec/lib/noted.js": "export function note() {}\n",
        "spec/lib/other.js": "export function other() {}\n",
        "spec/worker.ts": "export function work() {}\n",
        "src/lib/helpers.js": "export function far() {}\n",
        "src/all.ts": "import \"./lib/helpers\";\nimport \"../spec/lib/noted\";\nimport \"../spec/lib/other\";\n",
        "tests/vitest.config.ts": "export default { test: { globalSetup: [\"./utils/setup.ts\"] } };\n",
        "tests/utils/setup.ts": "export default function setup() {}\n",
    }));
    let rows = list(&root, "unimported-exports", "include_uncertain=1", &WORDS);
    let of_config = |row: &String| row.starts_with("tests/vitest");
    let rows: Vec<String> = rows.into_iter().filter(|row| !of_config(row)).collect();
    assert_eq!(
        rows,
        [
            "spec/lib/helpers.js default possibly loaded_by_computed_name spec/heap.spec.ts:3",
            "spec/lib/helpers.js record possibly loaded_by_computed_name spec/heap.spec.ts:3",
            "spec/lib/noted.js note no no_use_found -",
            "spec/lib/other.js other no no_use_found -",
            "spec/worker.ts work possibly loaded_by_computed_name spec/heap.spec.ts:6",
            "src/lib/helpers.js far no no_use_found -",
            "tests/utils/setup.ts default possibly loaded_by_computed_name tests/vitest.config.ts:1",
        ]
    );
}

/// A list of names, a template that makes them, the path of the file, and a page that
/// shows how to import it.
#[test]
fn a_text_that_names_an_export_leaves_a_doubt() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shop","private":true}"#,
        "vitest.config.ts": "export default { test: { globalSetup: [\"./test/prepare.ts\"] } };\n",
        "test/prepare.ts": "export function build() {}\nexport default function start() { build(); }\n",
        "src/presets.ts": "\
export const presets = [\"useCart\", \"open\", \"Shape\"];
export const maker = (kind: string) => `createLazy${kind}Part`;
export const hook = (kind: string) => `use${kind}`;
// \"useNote\"
export const server = resolve(folder, \"runtime/server\");
export const code = `import { written } from \"~/cart\";`;
",
        "src/cart.ts": "\
export function useCart() {}
export function useNote() {}
export function useTest() {}
export function open() {}
export function createLazyIfPart() {}
export function createLazyPart() {}
export type Shape = 1;
export const highlight = () => 1;
export const taught = () => 1;
export const written = () => 1;
",
        "src/runtime/server.ts": "export function serve() {}\n",
        "docs/page.mdx": "Text\n\n```ts\nimport { taught as t } from \"@/src/cart\";\nimport { highlight } from \"@/src/other\";\n```\n",
        "CHANGELOG.md": "```ts\nimport { highlight } from \"@/src/cart\";\n```\n",
        "a.test.ts": "import { test } from \"vitest\";\nimport \"./src/cart\";\nimport \"./src/presets\";\nimport \"./src/runtime/server\";\nimport \"./test/prepare\";\ntest(\"useTest\", () => {});\n",
    }));
    let rows = list(&root, "unimported-exports", "include_uncertain=1", &WORDS);
    let of_presets = |row: &String| row.starts_with("src/presets.ts") || row.starts_with("vitest");
    let rows: Vec<String> = rows.into_iter().filter(|row| !of_presets(row)).collect();
    assert_eq!(
        rows,
        [
            "src/cart.ts Shape no no_use_found -",
            "src/cart.ts createLazyIfPart possibly named_by_computed_name src/presets.ts:2",
            "src/cart.ts createLazyPart no no_use_found -",
            "src/cart.ts highlight no no_use_found -",
            "src/cart.ts open no no_use_found -",
            "src/cart.ts taught possibly named_in_text docs/page.mdx:4",
            "src/cart.ts useCart possibly named_in_text src/presets.ts:1",
            "src/cart.ts useNote no no_use_found -",
            "src/cart.ts useTest no no_use_found -",
            "src/cart.ts written possibly named_in_text src/presets.ts:6",
            "src/runtime/server.ts serve possibly loaded_by_computed_name src/presets.ts:5",
            "test/prepare.ts build possibly loaded_by_computed_name vitest.config.ts:1",
            "test/prepare.ts default possibly loaded_by_computed_name vitest.config.ts:1",
        ]
    );
    let functions = list(&root, "exported-functions-without-callers", "", &["file_path", "name"]);
    assert!(!functions.iter().any(|row| row == "test/prepare.ts start"), "{functions:?}");
}

/// The service that runs it knows the file and the name. Its file is imported here, but
/// nobody imports the function.
#[test]
fn a_handler_in_a_config_is_a_use_of_its_export() {
    let handlers = "\
functions:
  hello:
    handler: src/server.handler
  # handler: src/server.late
  other:
    handler: src/other.handler
    events: [\"src/server.quiet\"]
";
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shop","private":true}"#,
        "api/serverless.yml": handlers,
        "api/src/server.ts": "\
export type Router = 1;
export const handler = () => 1;
export const late = () => 1;
export const quiet = () => 1;
",
        "src/server.ts": "export type Router = 1;\nexport const handler = () => 1;\n",
        "a.test.ts": "import { test } from \"vitest\";\nimport type { Router } from \"./api/src/server\";\nimport type { Router as R } from \"./src/server\";\ntest(\"a\", () => {});\n",
    }));
    let rows = list(&root, "unimported-exports", "include_uncertain=1", &WORDS);
    let rows: Vec<String> = rows.into_iter().filter(|row| !row.contains(" Router ")).collect();
    assert_eq!(
        rows,
        [
            "api/src/server.ts handler possibly named_in_text api/serverless.yml:3",
            "api/src/server.ts late no no_use_found -",
            "api/src/server.ts quiet no no_use_found -",
            "src/server.ts handler no no_use_found -",
        ]
    );
}

#[test]
fn a_class_that_wrangler_names_is_used() {
    for (config, text) in [
        (
            "worker/wrangler.toml",
            "[[durable_objects.bindings]]\nclass_name = \"Room\"\n# class_name = \"Old\"\n",
        ),
        (
            "worker/wrangler.jsonc",
            "{\n  \"bindings\": [{ \"class_name\": \"Room\" }],\n  // \"class_name\": \"Old\"\n}\n",
        ),
    ] {
        let (_folder, root) = project(&json!({
            "package.json": r#"{"name":"shop","private":true}"#,
            config: text,
            "worker/index.ts": "export class Room {}\nexport class Old {}\n",
            "other/index.ts": "export class Room {}\n",
            "a.test.ts": "import { test } from \"vitest\";\nimport \"./worker\";\nimport \"./other\";\ntest(\"a\", () => {});\n",
        }));
        assert_eq!(
            list(&root, "unimported-exports", "include_uncertain=1", &WORDS),
            [
                "other/index.ts Room no no_use_found -".to_owned(),
                "worker/index.ts Old no no_use_found -".to_owned(),
                format!("worker/index.ts Room possibly named_in_text {config}:2"),
            ]
        );
    }
}

#[test]
fn a_file_that_is_imported_as_text_is_used_as_a_whole() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shop","private":true}"#,
        "src/script.ts": "export const start = () => 1;\nexport type Shape = 1;\n",
        "src/part.ts": "export default 1;\nexport const other = () => 1;\n",
        "a.test.ts": "import { test } from \"vitest\";\nimport text from \"./src/script.ts\" with { type: \"text\" };\nimport part from \"./src/part\";\ntest(text, () => part);\n",
    }));
    let rows = list(&root, "unimported-exports", "include_uncertain=1", &WORDS);
    assert_eq!(
        rows,
        [
            "src/part.ts other no no_use_found -",
            "src/script.ts Shape no no_use_found -",
            "src/script.ts start unknown handed_on a.test.ts:2",
        ]
    );
}

/// The tool of the package writes `lib/index.js` with `export * from` each folder. The
/// nearest `index.ts` is that of the tests, and it isn't what others get.
#[test]
fn an_entry_that_only_a_build_writes_does_not_begin_in_a_test() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shop-ui","main":"lib/index.js","types":"lib/index.d.ts","files":["lib"]}"#,
        "test/index.ts": "export const mount = () => 1;\n",
        "src/button/index.ts": "export const buttonProps = {};\n",
        "src/card/index.ts": "export const cardProps = {};\n",
        "src/lang/ja.ts": "export default {};\n",
        "src/a.test.ts": "import { test } from \"vitest\";\nimport \"./button\";\nimport \"./card\";\nimport { mount } from \"../test\";\ntest(\"a\", mount);\n",
    }));
    assert_eq!(list(&root, "unimported-exports", "", &WORDS[..4]), [""; 0]);
    assert_eq!(
        list(&root, "unimported-exports", "include_uncertain=1", &WORDS),
        [
            "src/button/index.ts buttonProps unknown called_from_outside package.json",
            "src/card/index.ts cardProps unknown called_from_outside package.json",
            "src/lang/ja.ts default unknown called_from_outside package.json",
        ]
    );
    let of_files = ["file_path", "used", "why"];
    assert_eq!(list(&root, "unreached-files", "", &of_files), [""; 0]);
    assert_eq!(
        list(&root, "unreached-files", "include_uncertain=1", &of_files),
        ["src/lang/ja.ts unknown called_from_outside"]
    );
}

/// Its own `package.json` says where it begins, and `demo/` isn't it.
#[test]
fn a_package_can_name_its_source() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"tiny","main":"dist/tiny.js","source":"src/index.js"}"#,
        "src/index.js": "export { tiny } from \"./create\";\n",
        "src/create.js": "export const tiny = 1;\nexport const more = 1;\n",
        "demo/tiny.js": "import { tiny } from \"../src\";\ntiny;\n",
    }));
    let words = ["file_path", "name", "used", "why"];
    assert_eq!(
        list(&root, "unimported-exports", "include_uncertain=1", &words),
        // Without the field, it would be `unknown`.
        ["src/create.js more no no_use_found"]
    );
}

/// A part of a package can have a build of its own, and declarations that somebody wrote.
#[test]
fn a_part_of_a_package_offers_what_its_source_has() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"ui","exports":{
            ".":"./src/index.js","./web":"./web/dist/server.js","./hooks":{"types":"./hooks/index.d.ts","default":"./hooks/dist/hooks.mjs"}}}"#,
        "src/index.js": "export const ui = 1;\n",
        "src/dead.js": "export const dead = 1;\n",
        "web/src/server.js": "export const serve = 1;\n",
        "hooks/index.d.ts": "export function useId(): string;\n",
        "hooks/index.js": "export const useId = () => \"\";\n",
        "a.test.js": "import { test } from \"vitest\";\nimport \"./src\";\nimport \"./src/dead\";\nimport \"./web/src/server\";\nimport \"./hooks\";\ntest(\"a\", () => {});\n",
    }));
    assert_eq!(
        list(&root, "unimported-exports", "", &WORDS[..4]),
        ["src/dead.js dead no no_use_found"]
    );
}

/// `lib-commonjs/index.js` comes from `src/index.ts` like `lib/index.js` does.
#[test]
fn a_build_can_have_a_folder_for_each_format() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"loader","main":"./lib-commonjs/index.js","types":"./lib-dts/index.d.ts"}"#,
        "src/index.ts": "export { load } from \"./load\";\n",
        "src/load.ts": "export const load = () => 1;\nexport const more = () => 1;\n",
        "src/dead.ts": "export const dead = 1;\n",
    }));
    let of_files = ["file_path", "used", "why"];
    assert_eq!(list(&root, "unreached-files", "", &of_files), ["src/dead.ts no no_use_found"]);
    assert_eq!(list(&root, "unimported-exports", "", &["name", "used"]), ["more no"]);
}

/// Both lists know it, also behind a file that only passes everything on.
#[test]
fn a_module_that_is_offered_as_a_name_offers_what_it_passes_on() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"lists","main":"index.ts","files":["index.ts"]}"#,
        "index.ts": "export * from \"./keys\";\n",
        "keys.ts": "export * as helpers from \"./helpers\";\n",
        "helpers/index.ts": "export * from \"./has\";\nexport function own() {}\n",
        "helpers/has.ts": "export function has() {}\n",
        "dead.ts": "export function dead() {}\n",
        "a.test.ts": "import { test } from \"vitest\";\nimport \".\";\nimport \"./dead\";\ntest(\"a\", () => {});\n",
    }));
    for recipe in ["unimported-exports", "exported-functions-without-callers"] {
        let words = &["file_path", "name", "used"];
        assert_eq!(list(&root, recipe, "", words), ["dead.ts dead no"], "{recipe}");
    }
}

/// Through two barrels, `inner.lib.used()` says what it takes, and `print(inner.lib)`
/// doesn't. An export that nobody takes is in both lists in either case.
#[test]
fn what_nobody_takes_from_a_module_in_a_module_is_in_both_lists() {
    let (_folder, root) = project(&json!({
        "sure/lib.ts": "export function used() {}\nexport function spare() {}\n",
        "sure/inner.ts": "export * as lib from \"./lib\";\n",
        "sure/index.ts": "export * as inner from \"./inner\";\n",
        "open/lib.ts": "export function some() {}\n",
        "open/inner.ts": "export * as lib from \"./lib\";\n",
        "open/index.ts": "export * as inner from \"./inner\";\n",
        "app.ts": "import { inner } from \"./sure\";\nimport { inner as other } from \"./open\";\ninner.lib.used();\nconsole.log(other.lib);\n",
    }));
    for recipe in ["unimported-exports", "exported-functions-without-callers"] {
        let words = &["file_path", "name", "used", "why", "seen_at"];
        let expected =
            ["open/lib.ts some unknown handed_on app.ts:4", "sure/lib.ts spare no no_use_found -"];
        assert_eq!(list(&root, recipe, "include_uncertain=1", words), expected, "{recipe}");
    }
}

/// Its folder is loaded by the tool, and the test imports only one of the two.
#[test]
fn a_migration_runs_both_ways() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shop","private":true}"#,
        "db/migrations/1-visits.ts": "export function up() {}\nexport function down() {}\nexport function help() {}\n",
        "db/other.ts": "export function up() {}\nexport function down() {}\n",
        "a.test.ts": "import { test } from \"vitest\";\nimport { up } from \"./db/migrations/1-visits\";\nimport { up as other } from \"./db/other\";\ntest(\"a\", () => { up(); other(); });\n",
    }));
    for recipe in ["unimported-exports", "exported-functions-without-callers"] {
        let words = &["file_path", "name", "used"];
        assert_eq!(
            list(&root, recipe, "", words),
            ["db/migrations/1-visits.ts help no", "db/other.ts down no"],
            "{recipe}"
        );
    }
}

/// Its folder is empty in a clone, and codemap never reads it.
#[test]
fn a_list_of_unused_code_names_the_submodules() {
    let (_folder, root) = project(&json!({
        "package.json": r#"{"name":"shop","private":true}"#,
        ".gitmodules": "[submodule \"ee\"]\n\tpath = src/ee\n\turl = https://example.com/ee\n",
        "src/a.ts": "export const a = 1;\n",
    }));
    let commit = "160000,bfd3616d748c40c55abcc674c3caae6a63271841,src/ee";
    let git = std::process::Command::new("git")
        .current_dir(&root)
        .args(["update-index", "--add", "--cacheinfo", commit])
        .output();
    assert!(git.unwrap().status.success());
    let expected = "This list is unsafe: `src/ee` is a submodule of Git, whose code codemap doesn't read, so what only it uses is listed as unused.";
    let answer = codemap(&root, &["query", "--recipe", "unreached-files"]);
    assert!(answer.err.contains(expected), "{}", answer.err);
    let answer = codemap(&root, &["query", "--recipe", "files-largest"]);
    assert!(!answer.err.contains("submodule"), "{}", answer.err);
}
