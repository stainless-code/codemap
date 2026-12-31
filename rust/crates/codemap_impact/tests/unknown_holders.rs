//! Who else may call a function, in the words of the answer. That none of these
//! is left out is the question of `never_complete.rs`.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;

use codemap_impact::{Directions, ImpactQuestion, find_impact};
use codemap_index::{Need, open_current};
use codemap_project::Config;
use codemap_project::config::Overrides;

const HANDED_ON: &str = "the whole module or object with `save` is passed on in b.ts:2";
/// So that nobody else has to load `a.ts`.
const IMPORTER: (&str, &str) = ("index.ts", "import './a';");
const CERTAIN: &str = "codemap knows of no place that may call it.";
const UNKNOWN_PATH: &str =
    "1 line may take it out of a file whose path is only known when the code runs, first b.ts:1";

const CASES: &[(&str, &str, &str)] = &[
    // An object without a name.
    ("register({ save() {} });", "", "can't follow the object that holds `save` in a.ts:1"),
    ("app.save = () => {};", "", "can't follow the object that holds `save` in a.ts:1"),
    ("export default { save() {} };", "import a from './a';\nregister(a);", HANDED_ON),
    ("export default { save() {} };", "", "can't follow the object that holds `save` in a.ts:1"),
    (
        "function f() { new Stream({ save() {} }); }",
        "",
        "can't follow the object that holds `save` in a.ts:1",
    ),
    (
        "class A { hooks = { save() {} }; }",
        "",
        "can't follow the object that holds `save` in a.ts:1",
    ),
    // A part of one.
    (PARTS, "import { api } from './a';\nregister(api.files);", HANDED_ON),
    (PARTS, "import { api } from './a';\nregister(api.users);", CERTAIN),
    (PARTS, "import { api } from './a';\napi.files.last();", CERTAIN),
    // A key out of an object.
    (OBJECT, "const Keys = { S: 'save' };\n(x as any)[Keys.S]();", "`*[Keys.S]` in b.ts:2."),
    (OBJECT, "const Keys = { S: 'open' };\n(x as any)[Keys.S]();", CERTAIN),
    // Taken out by a key, and called later.
    (OBJECT, "import { api } from './a';\nconst f = api[key];\nf();", HANDED_ON),
    (OBJECT, "import { api } from './a';\nconst f = api[at.key];\nf();", HANDED_ON),
    (OBJECT, "import * as all from './a';\nconst f = all.api[key];\nf();", HANDED_ON),
    (OBJECT, "import { api } from './a';\napi[key]();", "`api[key]` in b.ts:2."),
    (OBJECT, "import { api } from './a';\nconst f = api['open'];\nf();", CERTAIN),
    (PARTS, "import { api } from './a';\nconst f = api[one][two];\nf();", HANDED_ON),
    (PARTS, "import { api } from './a';\nconst f = api.files[key];\nf();", HANDED_ON),
    (PARTS, "import { api } from './a';\nconst f = api.users[key];\nf();", CERTAIN),
    (FUNCTION, "import * as all from './a';\nconst f = all[key];\nf();", HANDED_ON),
    // The options of a call in the middle of a chain.
    (
        "export const A = styled(B).withConfig({ save: (it) => it })<Props>`color: red;`;",
        "",
        "can't follow the object that holds `save` in a.ts:1",
    ),
    (
        "export const A = make({ save: (it) => it }).build;",
        "",
        "can't follow the object that holds `save` in a.ts:1",
    ),
    // The global object.
    ("declare global { function save(): void; }", "global.save();", "`global.save` in b.ts:1."),
    (
        "declare global { function save(): void; }",
        "globalThis.save();",
        "`globalThis.save` in b.ts:1.",
    ),
    // A file that is only known when the code runs.
    (FUNCTION, "const { save: go } = await import(path);\ngo();", UNKNOWN_PATH),
    (FUNCTION, "const { save: go } = require(path);\ngo();", UNKNOWN_PATH),
    (FUNCTION, "const { open: go } = await import(path);\ngo();", CERTAIN),
    // The place of a use on an unknown object.
    (OBJECT, "import { api } from './a';\nconst s = api.save;\ns();", "doesn't know, in b.ts:2"),
];
const FUNCTION: &str = "export function save() {}";
const OBJECT: &str = "export const api = { save() {} };";
const PARTS: &str = "export const api = { files: { save() {}, last() {} }, users: { a: 1 } };";

#[test]
fn an_answer_names_who_else_may_hold_the_function() {
    for (own, other, expected) in CASES {
        let files = [IMPORTER, ("package.json", "{}"), ("a.ts", *own), ("b.ts", *other)];
        let answer = ask(&files, "save", "a.ts");
        assert!(answer.contains(expected), "{own}\n{other}\n\n{answer}");
    }
}

/// The target, the code, and what the answer says of who may call it from outside.
const FROM_OUTSIDE: &[(&str, &str, &str)] = &[
    // The language.
    (
        "toJSON",
        "export class A { toJSON() {} }",
        "JavaScript calls `toJSON` by itself, as for `JSON.stringify(thing)`",
    ),
    (
        "then",
        "export const a = { then() {} };",
        "JavaScript calls `then` by itself, as for `await thing`",
    ),
    ("toString", "export function toString() {}", CERTAIN),
    // A decorator.
    (
        "list",
        "class A { @Get() list() {} }",
        "the decorator `@Get` in a.ts:1 gets `list` and may call it",
    ),
    (
        "A",
        "@Injectable() export class A {}",
        "the decorator `@Injectable` in a.ts:1 gets `A` and may call it",
    ),
    (
        "list",
        "@Injectable() export class A { list() {} }",
        "the decorator `@Injectable` in a.ts:1 gets `A` and may call `list`",
    ),
    ("list", "@Injectable() export class A { private list() {} }", CERTAIN),
    ("list", "@Injectable() export class A { #list() {} }", CERTAIN),
    (
        "list",
        "@Injectable() export class A { list() {} }\nnew A().list();",
        "codemap knows of no missing one.",
    ),
    (
        "list",
        "class A { @Get() list() {} }\nnew A().list();",
        "the decorator `@Get` in a.ts:1 gets `list` and may call it",
    ),
    ("list", "class A { @Get() list() {} }\nclass B { @Get() list() {} }", "and 1 more like it"),
    (
        "Dto",
        "class Dto {}\nclass A { add(@Body() dto: Dto) {} }",
        "the decorator `@Body` in a.ts:2 is on something of this type, and may call `Dto`",
    ),
    (
        "Dto",
        "class Dto {}\nclass A { @Field() dto: Dto; }",
        "the decorator `@Field` in a.ts:2 is on something of this type",
    ),
    ("Dto", "class Dto {}\nclass A { add(@Body() id: string, dto: Dto) {} }", ", only as a type."),
    // A class whose code isn't there.
    (
        "render",
        "class A extends Component { render() {} }",
        "`A` in a.ts:1 extends `Component`, whose code isn't in the index and may call `render`",
    ),
    (
        "render",
        "class A extends Component {}\nclass B extends A { render() {} }",
        "`A` in a.ts:1 extends `Component`",
    ),
    (
        "render",
        "class A extends mix(B) { render() {} }",
        "`A` in a.ts:1 extends a class that codemap can't follow, which may call `render`",
    ),
    (
        "onInit",
        "class A implements OnInit { onInit() {} }",
        "`A` in a.ts:1 implements `OnInit`, which isn't in the index, and whoever knows it may call `onInit`",
    ),
    ("onInit", "class A implements OnInit { static onInit() {} }", CERTAIN),
    ("reason", "class A extends Error { reason() {} }", CERTAIN),
    ("render", "class A {}\nclass B extends A { render() {} }", CERTAIN),
    // The callers of a constructor.
    (
        "A.constructor",
        "class A { constructor() {} }\nexport const a = new A();",
        "has 1 direct caller in 1 file. codemap knows of no missing one.",
    ),
    (
        "A.constructor",
        "class A { constructor() {} }\nclass B extends A {}\nnew B();",
        "has 1 direct caller in 1 file.",
    ),
    (
        "A.constructor",
        "class A { constructor() {} }\nclass B extends A { constructor() { super(); } }",
        "1 extends it",
    ),
    (
        "A.constructor",
        "class A { constructor() {} }\nregister(A);",
        "It is used without a call in 1 line of 1 file.",
    ),
    ("A.constructor", "class A { constructor() {} }", CERTAIN),
    (
        "load",
        "function load() {}\nclass A { constructor() { load(); } }\nfunction make() { new A(); }",
        "1 more caller is behind",
    ),
    // A property.
    (
        "size",
        "class A { @Input() set size(to) {} }",
        "No use of it was found, but the decorator `@Input` in a.ts:1 gets `size` and may use it",
    ),
    (
        "size",
        "class A implements Sized { get size() { return 1; } }",
        "whoever knows it may use `size`",
    ),
    ("size", "class A { get size() { return 1; } }", "codemap knows of no use of it."),
];

#[test]
fn an_answer_names_what_calls_a_function_from_outside() {
    for (target, code, expected) in FROM_OUTSIDE {
        let files = [IMPORTER, ("package.json", "{}"), ("a.ts", *code)];
        let answer = ask(&files, target, "a.ts");
        assert!(answer.contains(expected), "{target}\n{code}\n\n{answer}");
    }
}

#[test]
fn a_caller_further_up_may_call_the_function_itself_as_well() {
    let own = "export const api = { save() {} };\nexport function helper() { api.save(); }";
    let other = "import { helper } from './a';\nexport function entry(o: any) {\n  helper();\n  o.save();\n}";
    let answer = ask(&[("package.json", "{}"), ("a.ts", own), ("b.ts", other)], "save", "a.ts");
    assert!(
        answer.contains("1 more place may call it, codemap can't tell: `o.save` in b.ts:4."),
        "{answer}"
    );
}

/// An agent reads the first sentence, so a place that it doesn't name is lost.
#[test]
fn each_line_of_a_function_that_may_call_it_is_named() {
    let own = "export class Bell { ring() {} }";
    let other = "import type { Bell } from './a';\nexport function many(a: any, b: any) {\n  a.ring();\n  b.ring(); a.ring();\n  return a.b.ring();\n}\nexport const one = (c: any) => c.ring();";
    let answer =
        ask(&[("package.json", "{}"), ("a.ts", own), ("b.ts", other)], "Bell.ring", "a.ts");
    for expected in [
        "4 more places may call it, codemap can't tell: `a.ring` in b.ts:3 (also lines 4, 5), `c.ring` in b.ts:7. Look at them.",
        "b.ts:3 many: a.ring() may call Bell.ring (also lines 4, 5)\n",
    ] {
        assert!(answer.contains(expected), "{expected}\n\n{answer}");
    }
}

#[test]
fn a_module_that_is_exported_as_a_name_can_be_followed() {
    let other = "import { all } from './barrel';\nexport function entry() { all.save(); }";
    let files = [
        ("package.json", "{}"),
        ("a.ts", FUNCTION),
        ("barrel.ts", "export * as all from './a';"),
        ("b.ts", other),
    ];
    let answer = ask(&files, "save", "a.ts");
    assert!(
        answer.contains("has 1 direct caller in 1 file. codemap knows of no missing one."),
        "{answer}"
    );
}

#[test]
fn an_answer_names_who_imports_a_file_from_outside() {
    let page =
        "export default function Page() {}\nexport async function load() {}\nfunction own() {}";
    let api =
        "export function open() {}\nexport class Shop { close() {} }\nfunction own() {}\nopen();";
    let package = |more: &str| format!(r#"{{"name":"shop","exports":"./index.ts"{more}}}"#);
    let ask = |more: &str, target, in_path| {
        let files = [
            ("package.json", &*package(more)),
            ("index.ts", "export * from './api';"),
            ("api.ts", api),
            ("app/page.tsx", page),
        ];
        ask(&files, target, in_path)
    };
    let started =
        "`app/page.tsx` is a file that a framework, a tool or a person starts, which may call";
    for (target, in_path, expected) in [
        ("Page", "app/page.tsx", format!("{started} `Page`")),
        ("load", "app/page.tsx", format!("{started} `load`")),
        ("own", "app/page.tsx", CERTAIN.to_owned()),
        ("Shop", "api.ts", "the package `shop` offers `Shop` in index.ts".to_owned()),
        ("close", "api.ts", "the package `shop` offers `close` in index.ts".to_owned()),
        ("own", "api.ts", CERTAIN.to_owned()),
        // Somebody calls it, so nobody takes it for unused.
        ("open", "api.ts", "codemap knows of no missing one.".to_owned()),
    ] {
        let answer = ask("", target, in_path);
        assert!(answer.contains(&expected), "{target}\n\n{answer}");
    }
    let answer = ask(r#","private":true"#, "Shop", "api.ts");
    assert!(
        answer.contains("nothing that codemap reads imports `index.ts`, and what else loads it"),
        "{answer}"
    );
}

#[test]
fn no_script_uses_something_of_python() {
    let own = "class Box:\n    def turn(self): pass\ndef save(): pass\n";
    let other = "const Keys = { T: 'turn' };\n(x as any)[Keys.T]();
const { save, turn } = await import(path);\nsave();\nturn();";
    let files = [
        (".codemap/config.json", r#"{"python":true}"#),
        ("a.py", own),
        ("b.ts", other),
        ("c.ts", FUNCTION),
    ];
    for name in ["save", "turn"] {
        let answer = ask(&files, name, "a.py");
        assert!(answer.contains(CERTAIN), "{name}\n\n{answer}");
    }
    let answer = ask(&files, "save", "c.ts");
    assert!(answer.contains("first b.ts:3"), "{answer}");
}

fn ask(files: &[(&str, &str)], target: &str, in_path: &str) -> String {
    let folder = tempfile::tempdir().unwrap();
    let root = dunce::canonicalize(folder.path()).unwrap();
    let state = root.join(".codemap");
    fs::create_dir(&state).unwrap();
    for (file, code) in files {
        fs::create_dir_all(root.join(file).parent().unwrap()).unwrap();
        fs::write(root.join(file), code).unwrap();
    }
    let config = Config::load(&root, &state, None, &Overrides::default(), &mut |_| ()).unwrap();
    let need = Need { reader: "This test", churn: false, no_update: false };
    let index = open_current(&config, &need, &mut |_| ()).unwrap();
    let question = ImpactQuestion {
        target,
        in_path: Some(in_path),
        direction: Directions::Up,
        ..ImpactQuestion::default()
    };
    find_impact(&index.db, Some(&config), &question).unwrap().to_string()
}
