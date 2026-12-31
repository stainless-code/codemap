//! Moves of a symbol that looked right and weren't, and refusals without need.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod compiled;

use std::process::Command;

use compiled::symbols::{STRICTEST, moved, project};
use compiled::{Project, text, tsconfig};

const KEPT: &str =
    " With --keep-export, the old file still exports it, and these places stay as they are.";

fn stuck(reason: &str) -> String {
    format!("not everybody can follow. {reason}.{KEPT}")
}

const JSX: &str = "declare namespace JSX { interface IntrinsicElements { b: object } }\n";

fn with_jsx(options: &str, files: &[(&str, &str)]) -> Project {
    let project = project(files);
    project.write("src/jsx.d.ts", JSX);
    project.write("tsconfig.json", &tsconfig(&STRICTEST.replace("\"preserve\"", options)));
    project
}

const H: &str = "export const h = (..._all: unknown[]) => 1;\nexport const Frag = 1;\n";

#[test]
fn what_jsx_becomes_a_call_of_comes_along() {
    let pragma = "/** @jsx h */\n/** @jsxFrag Frag */\nimport { Frag, h } from \"./h\";\n\nexport const one = () => <b />;\nexport const both = () => <><b /></>;\n";
    let files = [("src/h.ts", H), ("src/a.tsx", pragma)];
    let done = with_jsx("\"react\"", &files).check_symbol(&["src/a.tsx#both", "src/new.tsx"]);
    assert_eq!(
        done.project.read("src/new.tsx"),
        "/** @jsx h */\n/** @jsxFrag Frag */\n\nimport { Frag, h } from \"./h\";\n\nexport const both = () => <><b /></>;\n"
    );
    assert_eq!(
        done.project.read("src/a.tsx"),
        "/** @jsx h */\n/** @jsxFrag Frag */\nimport { h } from \"./h\";\n\nexport const one = () => <b />;\n"
    );
    let plain = pragma.split_once("import").map(|(_, code)| format!("import{code}")).unwrap();
    let files = [("src/h.ts", H), ("src/a.tsx", &*plain)];
    let options = "\"react\", \"jsxFactory\": \"h\", \"jsxFragmentFactory\": \"Frag\"";
    let done = with_jsx(options, &files).check_symbol(&["src/a.tsx#one", "src/new.tsx"]);
    assert_eq!(
        done.project.read("src/new.tsx"),
        "import { h } from \"./h\";\n\nexport const one = () => <b />;\n"
    );
    // The file declares it itself.
    let own = "/** @jsx h */\nconst h = (..._all: unknown[]) => 1;\nexport const one = () => <b />;\nexport const two = () => <b />;\n";
    let done = with_jsx("\"react\"", &[("src/a.tsx", own)])
        .check_symbol(&["src/a.tsx#one", "src/new.tsx"]);
    assert!(done.project.read("src/new.tsx").contains("import { h } from \"./a\";"));
}

#[test]
fn jsx_that_means_something_else_there_does_not_move() {
    let project = with_jsx(
        "\"react\"",
        &[
            ("src/h.ts", H),
            (
                "src/a.tsx",
                "/** @jsx h */\nimport { h } from \"./h\";\n\nexport const one = () => <b />;\nexport const two = 2;\n",
            ),
            ("src/b.tsx", "/** @jsxImportSource other */\nexport const own = 1;\n"),
            ("src/c.tsx", "export const own = 1;\n"),
        ],
    );
    let refuses = |from: &str, to: &str| project.refuses(&[from, to]);
    assert_eq!(
        refuses("src/a.tsx#one", "src/b.tsx"),
        "src/a.tsx turns JSX into calls of h, and src/b.tsx into calls of other."
    );
    assert_eq!(
        refuses("src/a.tsx#one", "src/c.tsx"),
        "src/a.tsx turns JSX into calls of h, and src/c.tsx into calls of React.createElement."
    );
    assert_eq!(
        refuses("src/a.tsx#one", "src/one.ts"),
        "src/a.tsx:4 has JSX, which only a .tsx file can have. Move it to src/one.tsx."
    );
    project.write("src/same.ts", "export const same = <T>(it: T) => it;\n");
    assert_eq!(
        refuses("src/same.ts#same", "src/c.tsx"),
        "src/c.tsx would have a syntax error: in a .tsx file, <T> starts a tag. Write <T,> for a function and x as T for a cast first."
    );
    project.check_symbol(&["src/a.tsx#two", "src/b.tsx"]);
}

#[test]
fn a_package_that_does_not_say_what_jsx_becomes_is_no_obstacle() {
    let files = [
        ("one/a.tsx", "export const one = () => <b />;\nexport const two = 2;\n"),
        ("one/tsconfig.json", r#"{ "compilerOptions": { "jsx": "react-jsx" } }"#),
        ("two/b.tsx", "export const own = () => <b />;\n"),
        ("two/tsconfig.json", r#"{ "compilerOptions": { "strict": true } }"#),
    ];
    let done = Project::new(&files).check_symbol(&["one/a.tsx#one", "two/b.tsx"]).project;
    done.check_symbol(&["two/b.tsx#one", "one/a.tsx"]);
}

/// Runs a module in Node.
fn printed(project: &Project, file: &str) -> String {
    let output = Command::new("node").arg(file).current_dir(&project.root).output().unwrap();
    text(&output)
}

#[test]
fn a_value_stands_above_the_first_call_that_reads_it() {
    let files = [
        ("package.json", r#"{ "type": "module" }"#),
        (
            "a.js",
            "import { rate } from \"./b.js\";\n\nexport const val = 21;\nexport const late = () => rate;\n",
        ),
        (
            "b.js",
            "import { val } from \"./a.js\";\n\nconst make = () => val * 2;\nfunction hoisted() {\n  return make();\n}\nexport const doubled = hoisted();\nexport const rate = 3;\nconsole.log(doubled);\n",
        ),
    ];
    let project = Project::new(&files);
    let before = printed(&project, "b.js");
    let done = project.check_symbol(&["a.js#val", "b.js"]).project;
    assert_eq!(printed(&done, "b.js"), before);
    assert_eq!(before, "42\n");
    assert!(done.read("b.js").contains("}\nexport const val = 21;\n\nexport const doubled"));

    let files = [
        ("package.json", r#"{ "type": "module" }"#),
        (
            "a.js",
            "import { rate } from \"./b.js\";\n\nexport const other = 1;\nexport const early = () => rate;\nexport const value = early();\n",
        ),
        (
            "b.js",
            "import { value } from \"./a.js\";\n\nconst read = () => value;\nexport const now = () => read();\nexport const first = [1].map(read);\nexport const rate = 3;\n",
        ),
    ];
    assert_eq!(
        Project::new(&files).refuses(&["a.js#early,value", "b.js"]),
        "b.js:5 needs the moved code while the file loads, and that needs rate, which b.js declares only later."
    );
}

#[test]
fn a_helper_that_nobody_outside_can_take_is_no_obstacle() {
    let files = [
        (
            "src/a.ts",
            "const inner = (it: number) => it + 1;\nexport const one = () => inner(1);\nexport const two = () => inner(2);\n",
        ),
        ("src/index.ts", "export * as a from \"./a\";\n"),
        ("src/uses.ts", "import * as a from \"./a\";\n\nexport const all = { ...a };\n"),
    ];
    let done = project(&files).check_symbol(&["src/a.ts#inner", "src/new.ts"]).project;
    assert_eq!(done.read("src/new.ts"), "export const inner = (it: number) => it + 1;\n");
}

#[test]
fn a_whole_module_as_a_value_has_no_types() {
    let files = [
        ("src/a.ts", "export type Kind = 1;\nexport const one: Kind = 1;\nexport const two = 2;\n"),
        ("src/uses.ts", "import * as a from \"./a\";\n\nexport const all = { ...a };\n"),
        (
            "src/spy.ts",
            "import * as a from \"./a\";\n\ndeclare const vi: { spyOn(all: object, name: string): void };\nvi.spyOn(a, \"one\");\n",
        ),
    ];
    moved(&files, "src/a.ts#Kind", "src/new.ts");
    let mock = [
        files[0],
        (
            "src/mock.ts",
            "import type * as a from \"./a\";\n\ndeclare const real: <T>() => T;\nexport const all = { ...real<typeof a>(), two: 3 };\n",
        ),
    ];
    let done = project(&mock).check_symbol(&["src/a.ts#one", "src/new.ts"]);
    assert_eq!(
        done.left_alone(),
        ["src/mock.ts: ./a (one is in src/new.ts now, and this names src/a.ts)"]
    );
    let only_spy = [files[0], files[2]];
    let done = project(&only_spy).check_symbol(&["src/a.ts#two", "src/new.ts"]).project;
    assert_eq!(
        done.refuses(&["src/a.ts#one", "src/new.ts"]),
        stuck("src/spy.ts:4 takes it as a.one")
    );
}

#[test]
fn an_import_keeps_its_attributes() {
    let code = "import data from \"./data.json\" with { type: \"json\" };\nimport { more } from './more' with { \"kind\": 'x' }\n\nexport const version = () => data.version + more;\nexport const other = () => more;\n";
    let files = [
        ("src/data.json", "{ \"version\": 1 }\n"),
        ("src/more.ts", "export const more = 1;\n"),
        ("src/a.ts", code),
    ];
    let done = moved(&files, "src/a.ts#version", "src/lib/version.ts");
    assert_eq!(
        done.read("src/lib/version.ts"),
        "import data from \"../data.json\" with { type: \"json\" };\nimport { more } from \"../more\" with { \"kind\": 'x' };\n\nexport const version = () => data.version + more;\n"
    );
    // The old word, which the compiler knows no more.
    let old = [
        (
            "a.js",
            "import data from \"./data.json\" assert { type: \"json\" };\n\nexport const version = () => data.version;\n",
        ),
        ("data.json", "{}\n"),
    ];
    let done = Project::new(&old).check_symbol(&["a.js#version", "b.js"]).project;
    assert!(
        done.read("b.js")
            .starts_with("import data from \"./data.json\" assert { type: \"json\" };\n")
    );
}

#[test]
fn an_import_in_a_comment_is_split_too() {
    let files = [
        ("src/a.ts", "export type Foo = 1;\nexport type Stay = 2;\n"),
        (
            "src/one.js",
            "/** @import { Foo, Stay } from './a' */\n/** @type {[Foo, Stay]} */\nexport const all = [1, 2];\n",
        ),
        (
            "src/lines.js",
            "/**\n * Text.\n * @import { Stay, Foo } from \"./a\"\n */\n/** @type {[Foo, Stay]} */\nexport const all = [1, 2];\n",
        ),
    ];
    let done = moved(&files, "src/a.ts#Foo", "src/new.ts");
    assert_eq!(
        done.read("src/one.js"),
        "/** @import { Stay } from './a' */\n/** @import { Foo } from './new' */\n/** @type {[Foo, Stay]} */\nexport const all = [1, 2];\n"
    );
    assert_eq!(
        done.read("src/lines.js"),
        "/**\n * Text.\n * @import { Stay } from \"./a\"\n * @import { Foo } from \"./new\"\n */\n/** @type {[Foo, Stay]} */\nexport const all = [1, 2];\n"
    );
}

#[test]
fn a_name_that_is_a_text_stays_one() {
    let files = [
        ("src/a.ts", "const foo = 1;\nexport { foo as 'foo-bar' };\nexport const stay = 2;\n"),
        (
            "src/uses.ts",
            "import { 'foo-bar' as foo, stay } from './a';\n\nexport const all = foo + stay;\n",
        ),
        ("src/index.ts", "export * from './a';\n"),
    ];
    let done = moved(&files, "src/a.ts#foo", "src/new.ts");
    assert_eq!(done.read("src/new.ts"), "const foo = 1;\n\nexport { foo as 'foo-bar' };\n");
    assert!(done.read("src/uses.ts").contains("import { 'foo-bar' as foo } from './new';"));
    assert!(done.read("src/index.ts").contains("export { 'foo-bar' } from './new';"));
    let kept = ["src/a.ts#foo", "src/new.ts", "--keep-export"];
    let done = project(&files).check_symbol(&kept).project;
    assert!(
        done.read("src/a.ts").contains("export { 'foo-bar' } from \"./new\";")
            || done.read("src/a.ts").contains("export { 'foo-bar' } from './new';")
    );
}

#[test]
fn whoever_takes_one_name_from_a_loaded_module_follows() {
    let files = [
        ("src/a.ts", "export const foo = 1;\nexport const stay = 2;\nexport type Kind = 3;\n"),
        (
            "src/types.ts",
            "export type One = typeof import(\"./a\")[\"foo\"];\nexport type Two = (typeof import(\"./a\"))[\"foo\"];\nexport type Three = typeof import(\"./a\").foo;\nexport type Stays = typeof import(\"./a\")[\"stay\"];\n",
        ),
        (
            "src/then.ts",
            "export const one = () => import(\"./a\").then((it) => ({ default: it.foo }));\nexport const two = () => import(\"./a\").then(({ foo: own }) => own);\nexport const three = async () => {\n  const all = await import(\"./a\");\n  return all.foo + all[\"foo\"];\n};\nexport const stays = () => import(\"./a\").then((it) => it.stay);\nvoid import(\"./a\");\n",
        ),
        ("src/name.ts", "import * as a from \"./a\";\n\nexport const stays = a[\"stay\"];\n"),
    ];
    let done = moved(&files, "src/a.ts#foo", "src/new.ts");
    let count = |path: &str| {
        let text = done.read(path);
        (text.matches("\"./new\"").count(), text.matches("\"./a\"").count())
    };
    assert_eq!((count("src/types.ts"), count("src/then.ts")), ((3, 1), (3, 2)));

    for whole in [
        "export const load = () => import(\"./a\");\n",
        "export const all = await import(\"./a\");\n",
    ] {
        let with = |text: &str| project(&[files[0], ("src/whole.ts", text)]);
        assert_eq!(
            with(whole).check_symbol(&["src/a.ts#foo", "src/new.ts"]).left_alone(),
            ["src/whole.ts: ./a (foo is in src/new.ts now, and this names src/a.ts)"]
        );
        assert_eq!(
            with(&format!("{whole}export const foo = 1;\n"))
                .refuses(&["src/a.ts#foo", "src/new.ts"]),
            stuck("src/whole.ts:1 takes the whole module \"./a\"")
        );
    }

    let files = [
        files[0],
        (
            "src/late.ts",
            "export const both = async () => {\n  const { foo, stay } = await import(\"./a\");\n  return foo + stay;\n};\n",
        ),
        ("src/name.ts", "import * as a from \"./a\";\n\nexport const own = a[\"foo\"];\n"),
        ("src/own.ts", "import { foo as mine } from \"./a\";\n\nexport const own = mine;\n"),
    ];
    let project = project(&files);
    assert_eq!(
        project.refuses(&["src/a.ts#foo", "src/new.ts"]),
        stuck(
            "src/late.ts:2 takes foo together with stay from \"./a\". src/name.ts:3 takes it as a.foo"
        )
    );
    assert_eq!(
        project.refuses(&["src/a.ts#foo", "src/own.ts"]),
        "src/own.ts:1 imports foo as mine. Give it its own name there first."
    );
}

#[test]
fn what_others_add_to_a_type_goes_with_it() {
    let files = [
        (
            "src/a.ts",
            "export interface Box { size: number }\nexport interface Other { it: number }\n",
        ),
        (
            "src/adds.ts",
            "export {};\ndeclare module \"./a\" {\n  interface Box { extra: string }\n}\n",
        ),
        (
            "src/uses.ts",
            "import type { Box } from \"./a\";\n\nexport const box: Box = { size: 1, extra: \"\" };\n",
        ),
    ];
    let done = moved(&files, "src/a.ts#Box", "src/box.ts");
    assert!(done.read("src/adds.ts").contains("declare module \"./box\" {"));
    let both =
        files[1].1.replace("  interface Box", "  interface Other { more: 1 }\n  interface Box");
    let project = project(&[files[0], ("src/adds.ts", &both), files[2]]);
    assert_eq!(
        project.refuses(&["src/a.ts#Box", "src/box.ts"]),
        stuck("src/adds.ts:2 adds to Box and Other of src/a.ts in one block")
    );
    let kept = project.check_symbol(&["src/a.ts#Box", "src/box.ts", "--keep-export"]).project;
    assert_eq!(kept.read("src/adds.ts"), both);
}

#[test]
fn a_type_can_be_exported_and_its_value_not() {
    let files = [(
        "src/a.ts",
        "const { Kind } = { Kind: { A: 1 } };\nexport type Kind = 1;\nexport const one = () => Kind.A;\nexport const two = (it: Kind) => it;\nexport const three = (it: typeof Kind) => it.A;\nexport const four = () => Kind.A;\n",
    )];
    let opened = |name: &str| {
        let done = moved(&files, &format!("src/a.ts#{name}"), "src/new.ts");
        done.read("src/a.ts").starts_with("export const { Kind }")
    };
    assert_eq!(["one", "two", "three"].map(opened), [true, false, true]);

    let files = [(
        "src/a.ts",
        "type Kind = 1;\nexport const Kind = { A: 1 };\nexport const one = (it: Kind) => it;\n",
    )];
    let done = moved(&files, "src/a.ts#Kind", "src/new.ts");
    assert_eq!(done.read("src/new.ts"), "export type Kind = 1;\nexport const Kind = { A: 1 };\n");
}

#[test]
fn a_new_import_can_replace_one_with_a_comment() {
    let files = [
        ("src/client.ts", "export class Client {}\n"),
        (
            "src/a.ts",
            "// About this file.\n\n// eslint-disable-next-line\nimport { Client } from \"./client\";\n\nconst make = () => new Client();\n\nexport const it = make();\n",
        ),
    ];
    let into_types = [
        (
            "src/a.ts",
            "export interface Made { a: 1 }\nexport const make = (): Made => ({ a: 1 });\nexport const stay = 1;\n",
        ),
        ("src/types.ts", "export interface Own { b: 1 }\n"),
        (
            "src/uses.ts",
            "// eslint-disable-next-line\nimport { make, type Made } from \"./a\";\nimport type { Own } from \"./types\";\n\nexport const all: [Made, Own] = [make(), { b: 1 }];\n",
        ),
    ];
    let done = moved(&into_types, "src/a.ts#Made,make", "src/types.ts");
    assert!(done.read("src/uses.ts").starts_with(
        "// eslint-disable-next-line\nimport { make } from \"./types\";\nimport type { Own, Made } from \"./types\";\n"
    ));
    let done = moved(&files, "src/a.ts#make", "src/new.ts");
    assert_eq!(
        done.read("src/a.ts"),
        "// About this file.\n\nimport { make } from \"./new\";\n\nexport const it = make();\n"
    );
}

#[test]
fn a_statement_with_two_names_gets_one_export() {
    let files = [(
        "src/a.ts",
        "const { a, b } = { a: 1, b: 2 };\nexport const sum = () => a + b;\nexport const more = () => a - b;\n",
    )];
    let done = moved(&files, "src/a.ts#sum", "src/new.ts");
    assert!(done.read("src/a.ts").starts_with("export const { a, b } ="));
    let done = moved(&files, "src/a.ts#a,b", "src/new.ts");
    assert_eq!(done.read("src/new.ts"), "export const { a, b } = { a: 1, b: 2 };\n");
}

#[test]
fn react_without_an_import_is_the_same_one() {
    let react = "declare namespace React { type Node = string; const version: string; }\nexport = React;\nexport as namespace React;\n";
    let files = [
        ("node_modules/react/index.d.ts", react),
        ("node_modules/react/package.json", r#"{ "name": "react", "types": "index.d.ts" }"#),
        ("src/a.ts", "export const show = (it: React.Node) => it;\nexport const stay = 1;\n"),
        ("src/b.ts", "import * as React from \"react\";\n\nexport const own = React.version;\n"),
        ("src/c.ts", "export const React = 1;\n"),
    ];
    let done = moved(&files, "src/a.ts#show", "src/b.ts");
    assert!(done.read("src/b.ts").ends_with("export const show = (it: React.Node) => it;\n"));
    let back = done.check_symbol(&["src/b.ts#own", "src/a.ts"]).project;
    assert!(back.read("src/a.ts").contains("import * as React from \"react\";"));
    assert_eq!(
        project(&files).refuses(&["src/a.ts#show", "src/c.ts"]),
        "src/a.ts:1 means the global React, but src/c.ts has a React of its own."
    );
}

#[test]
fn a_new_import_looks_like_those_around() {
    let files = [
        (
            "src/a.ts",
            "export interface Foo { id: number }\nexport const make = (): Foo => ({ id: 1 });\n",
        ),
        ("src/uses.ts", "import { make } from './a'\nexport const x = make()\n"),
        ("src/line.ts", "export const a = 1; export const b = 2; // both\n"),
        ("src/tail.ts", "export const old = 1;\r\nexport const more = () => old;\r\n"),
        ("src/bare.ts", "export const bare = 0"),
    ];
    let done = moved(&files, "src/a.ts#Foo", "src/foo.ts");
    assert!(
        done.read("src/a.ts").starts_with("import type { Foo } from './foo'\n\nexport const make")
    );
    let done = done.check_symbol(&["src/line.ts#a", "src/one.ts"]).project;
    assert_eq!(done.read("src/line.ts"), "export const b = 2; // both\n");
    let done = done.check_symbol(&["src/line.ts#b", "src/one.ts"]).project;
    assert_eq!(done.read("src/one.ts"), "export const a = 1;\n\nexport const b = 2; // both\n");
    // A script beside them says nothing about the ending in TypeScript.
    let script = [
        ("src/tools/a.js", "import { b } from \"./b.js\";\n\nexport const a = b;\n"),
        ("src/tools/b.js", "export const b = 1;\n"),
        ("src/a.ts", "export const one = 1;\nexport const two = () => one;\n"),
    ];
    let new = moved(&script, "src/a.ts#one", "src/new.ts");
    assert!(
        new.read("src/a.ts").contains("import { one } from \"./new\";"),
        "{}",
        new.read("src/a.ts")
    );
    // How a build loads one file says nothing about the next one.
    let worker = [
        (
            "a.js",
            "import Worker from './w.js?worker';\n\nexport const one = 1;\nexport const two = () => [one, Worker];\n",
        ),
        ("w.js", "export default 1;\n"),
    ];
    let new = Project::new(&worker).check_symbol(&["a.js#one", "b.js"]).project;
    assert!(new.read("a.js").contains("import { one } from './b.js';"), "{}", new.read("a.js"));
    let new = Project::new(&worker).check_symbol(&["a.js#two", "b.js"]).project;
    assert!(new.read("b.js").contains("import { one } from './a.js';"), "{}", new.read("b.js"));
    let done = done.check_symbol(&["src/tail.ts#old", "src/bare.ts"]).project;
    assert_eq!(done.read("src/bare.ts"), "export const bare = 0\r\n\r\nexport const old = 1;\r\n");
}
