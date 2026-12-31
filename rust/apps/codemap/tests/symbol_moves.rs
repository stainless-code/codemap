//! `codemap move a.ts#name b.ts`, through the program. The compiler says whether
//! it is right.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod compiled;

use std::process::Command;

use compiled::{Project, git, text, tsconfig};
use serde_json::Value;

/// Unused names, types that are imported as values, and names that are hidden by
/// others: the strictest settings that people use.
const STRICTEST: &str = r#""module": "esnext", "moduleResolution": "bundler", "jsx": "preserve", "noUnusedLocals": true, "verbatimModuleSyntax": true, "isolatedModules": true"#;

struct Moved {
    project: Project,
    answer: Value,
}

fn project(files: &[(&str, &str)]) -> Project {
    let config = tsconfig(STRICTEST);
    let project =
        Project::new(&[("tsconfig.json", &*config), ("package.json", r#"{ "type": "module" }"#)]);
    for (path, code) in files {
        project.write(path, code);
    }
    project
}

impl Project {
    fn check_symbol(self, args: &[&str]) -> Moved {
        assert_eq!(self.compile(), "", "before the move");
        let before = self.files();
        let run = |more: &str| self.json(&[&["move"], args, &["--json", more]].concat());
        let mut dry = run("--dry-run");
        assert_eq!(self.files(), before, "a dry run writes nothing");
        let answer = run("--yes");
        assert_eq!(answer["applied"], true, "{answer}");
        for field in ["mode", "applied"] {
            dry[field] = answer[field].clone();
        }
        assert_eq!(dry, answer, "a dry run says the same");
        let updated = self.links();
        assert!(self.run(&["--full"]).status.success());
        assert_eq!(updated, self.links(), "an updated index is a new one");
        let texts: Vec<_> = self
            .files()
            .into_iter()
            .map(|(path, text)| (path, String::from_utf8(text).unwrap()))
            .collect();
        assert_eq!(self.compile(), "", "after the move\n{answer}\n{texts:#?}");
        Moved { project: self, answer }
    }

    /// The reason, and nothing was written.
    fn refuses(&self, args: &[&str]) -> String {
        let before = self.files();
        let output = self.run(&[&["move"], args, &["--yes"]].concat());
        assert!(!output.status.success(), "{}", text(&output));
        assert_eq!(self.files(), before);
        let said = text(&output);
        said.trim_ascii_end().rsplit("codemap move: ").next().unwrap().to_owned()
    }
}

impl Moved {
    fn left_alone(&self) -> Vec<String> {
        let left = self.answer["left_alone"].as_array().unwrap().iter();
        left.map(|it| {
            let field = |name: &str| it[name].as_str().unwrap().to_owned();
            format!("{}: {} ({})", field("file_path"), field("text"), field("reason"))
        })
        .collect()
    }
}

fn moved(files: &[(&str, &str)], from: &str, to: &str) -> Project {
    let moved = project(files).check_symbol(&[from, to]);
    assert_eq!(moved.left_alone(), [""; 0]);
    moved.project
}

#[test]
fn a_function_gets_a_file_of_its_own() {
    let old = r#"// Copyright of somebody
import { readFile } from "node:fs";
import type { Money, Currency } from "./money";
import { round, zero } from "./math";

export const RATE = 2;

/**
 * What the text says.
 */
// It is slow.
export function parsePrice(text: string): Money {
    return { value: round(Number(text)) * RATE }; // no currency
} // the end

export function free(): Money {
    return parsePrice(String(zero)) ?? readFile;
}

export type Named = Currency;
"#;
    let files = [
        ("node.d.ts", "declare module \"node:fs\" { export const readFile: never; }\n"),
        (
            "src/money.ts",
            "export type Money = { value: number };\nexport type Currency = string;\n",
        ),
        ("src/math.ts", "export const round = (it: number) => it;\nexport const zero = 0;\n"),
        ("src/a.ts", old),
    ];
    let moved = project(&files).check_symbol(&["src/a.ts#parsePrice", "src/lib/price.ts"]);
    let circle = "src/a.ts: src/lib/price.ts (the two import each other now, in a circle. Nothing needs it while the files load)";
    assert_eq!(moved.left_alone(), [circle]);
    let project = moved.project;
    assert_eq!(
        project.read("src/lib/price.ts"),
        r#"import type { Money } from "../money";
import { round } from "../math";
import { RATE } from "../a";

/**
 * What the text says.
 */
// It is slow.
export function parsePrice(text: string): Money {
    return { value: round(Number(text)) * RATE }; // no currency
} // the end
"#
    );
    assert_eq!(
        project.read("src/a.ts"),
        r#"// Copyright of somebody
import { readFile } from "node:fs";
import type { Money, Currency } from "./money";
import { zero } from "./math";
import { parsePrice } from "./lib/price";

export const RATE = 2;

export function free(): Money {
    return parsePrice(String(zero)) ?? readFile;
}

export type Named = Currency;
"#
    );
}

#[test]
fn everything_with_the_name_moves_together() {
    let old = r#"export function find(id: number): string;
export function find(id: string): number;
export function find(id: unknown): unknown {
  return id;
}

export interface Shape {
  side: number;
}
export const Shape = { side: 1 };

function Button(): number {
  return 1;
}
Button.label = "Button";

type Inner = { a: 1 };
const other = 1;
export { Button, type Inner as Outer, other };
"#;
    let users = r#"import { Button, find, Shape, type Outer, other } from "./a";

export const all: [number, number, string, Shape, Outer] = [Button(), other, Button.label, Shape, { a: find("1") as 1 }];
"#;
    let files = [("src/a.ts", old), ("src/b.ts", users)];
    let project = moved(&files, "src/a.ts#find,Shape,Button,Inner", "src/new.ts");
    assert_eq!(
        project.read("src/new.ts"),
        r#"export function find(id: number): string;
export function find(id: string): number;
export function find(id: unknown): unknown {
  return id;
}

export interface Shape {
  side: number;
}
export const Shape = { side: 1 };

export function Button(): number {
  return 1;
}
Button.label = "Button";

type Inner = { a: 1 };

export { type Inner as Outer };
"#
    );
    assert_eq!(project.read("src/a.ts"), "const other = 1;\nexport { other };\n");
    assert_eq!(
        project.read("src/b.ts").split("\n\n").next().unwrap(),
        "import { other } from \"./a\";\nimport { Button, find, Shape, type Outer } from \"./new\";"
    );
}

#[test]
fn a_file_that_is_there_keeps_its_style() {
    let old = r#"import { one, two, three } from "./numbers";
import * as path from "./path";
import type { Kind } from "./kinds";

export const sum = (it: Kind) => one + two + path.length + it.size;
export const rest = three;
"#;
    let new = r"import { two } from './numbers'
import type {
    Other,
} from './kinds'

export const own: Other = two
";
    let files = [
        ("src/numbers.ts", "export const one = 1, two = 2, three = 3;\n"),
        ("src/path.ts", "export const length = 1;\n"),
        ("src/kinds.ts", "export type Kind = { size: number };\nexport type Other = number;\n"),
        ("src/a.ts", old),
        ("src/new.ts", new),
    ];
    let project = moved(&files, "src/a.ts#sum", "src/new.ts");
    assert_eq!(
        project.read("src/new.ts"),
        r"import { two, one } from './numbers'
import type {
    Other,
    Kind,
} from './kinds'
import * as path from './path'

export const own: Other = two

export const sum = (it: Kind) => one + two + path.length + it.size;
"
    );
    assert_eq!(
        project.read("src/a.ts"),
        "import { three } from \"./numbers\";\n\nexport const rest = three;\n"
    );
}

#[test]
fn a_file_can_get_back_what_it_imported() {
    let files = [
        (
            "src/a.ts",
            "import { Kind } from \"./kinds\";\n\nexport const rate = 2;\nexport const more = 3;\nexport const price = () => new Kind(rate);\n",
        ),
        (
            "src/kinds.ts",
            "export class Kind {\n  constructor(readonly it: number) {}\n}\nexport type Other = Kind;\n",
        ),
        (
            "src/new.ts",
            "import type { Kind, Other } from \"./kinds\";\nimport { price, more } from \"./a\";\n\nexport const all: Kind[] = [price()];\nexport const others: Other[] = [new (price().constructor as any)(more)];\nexport { price };\n",
        ),
    ];
    let done = project(&files).check_symbol(&["src/a.ts#price", "src/new.ts"]);
    assert_eq!(
        done.project.read("src/new.ts"),
        "import type { Other } from \"./kinds\";
import { more, rate } from \"./a\";
import { Kind } from \"./kinds\";

export const price = () => new Kind(rate);

export const all: Kind[] = [price()];
export const others: Other[] = [new (price().constructor as any)(more)];
"
    );
    assert_eq!(done.project.read("src/a.ts"), "export const rate = 2;\nexport const more = 3;\n");
}

#[test]
fn whoever_imports_it_follows() {
    let files = [
        ("src/a.ts", "export const one = 1;\nexport const two = 2;\nexport type Three = 3;\n"),
        ("src/new.ts", "export const own = 0;\n"),
        ("src/alone.ts", "import { one } from './a'\nexport default one\n"),
        (
            "src/some.ts",
            "import {\n  one as first, // the first\n  two,\n} from \"./a\";\n\nexport const all = [first, two];\n",
        ),
        (
            "src/both.ts",
            "import { own } from \"./new\";\nimport { one } from \"./a\";\n\nexport const all = [one, own];\n",
        ),
        ("src/index.ts", "export * from \"./a\";\n"),
        (
            "src/named.ts",
            "export { one, two as second } from \"./a\";\nexport type { Three } from \"./a\";\n",
        ),
        (
            "src/through.ts",
            "import { one, type Three } from \"./index\";\n\nexport const all: Three | 1 = one;\n",
        ),
        (
            "src/late.ts",
            "export const late = async () => (await import(\"./a\")).one;\nexport const apart = async () => {\n  const { one } = await import(\"./a\");\n  return one;\n};\nexport type Third = import(\"./a\").Three;\n",
        ),
        ("src/two.ts", "import * as a from \"./a\";\n\nexport const two = a.two;\n"),
        ("src/new.test.ts", "export const other = import(\"./new\");\n"),
    ];
    let project = moved(&files, "src/a.ts#one,Three", "src/new.ts");
    let read = |path: &str| project.read(&format!("src/{path}.ts"));
    assert_eq!(
        read("new"),
        "export const own = 0;\n\nexport const one = 1;\n\nexport type Three = 3;\n"
    );
    assert_eq!(read("alone"), "import { one } from './new'\nexport default one\n");
    assert_eq!(
        read("some"),
        "import {\n  two,\n} from \"./a\";\nimport { one as first } from \"./new\";\n\nexport const all = [first, two];\n"
    );
    assert_eq!(
        read("both"),
        "import { own, one } from \"./new\";\n\nexport const all = [one, own];\n"
    );
    assert_eq!(
        read("index"),
        "export * from \"./a\";\nexport { one } from \"./new\";\nexport type { Three } from \"./new\";\n"
    );
    assert_eq!(
        read("named"),
        "export { two as second } from \"./a\";\nexport { one } from \"./new\";\nexport type { Three } from \"./new\";\n"
    );
    assert!(read("late").matches("./new").count() == 3 && !read("late").contains("./a"));
    assert!(read("two").contains("./a"));
}

#[test]
fn a_long_list_of_names_gets_a_line_for_each() {
    let names = ["firstLongName", "secondLongName", "thirdLongName", "fourthLongName"];
    let list = names.map(|name| format!("    {name},\n")).concat();
    let declared = names.map(|name| format!("export const {name} = 1;\n")).concat();
    let import = format!("import {{\n{list}}} from \"./names\";\n");
    let code = format!("export const all = () => [{}];\n", names.join(", "));
    let old = format!("{import}\n{code}");
    let files = [("src/names.ts", &*declared), ("src/a.ts", &*old)];
    let project = project(&files).check_symbol(&["src/a.ts#all", "src/new.ts"]).project;
    assert_eq!(project.read("src/new.ts"), old);
}

#[test]
fn an_import_of_the_same_name_is_not_always_the_same_thing() {
    let files = [
        ("src/a.ts", "export const one = 1;\n"),
        ("src/other.ts", "export const one = 2;\n"),
        ("src/index.ts", "export * from \"./a\";\n"),
        ("src/new.ts", "import { one } from \"./other\";\n\nexport const all = one;\n"),
        ("src/through.ts", "import { one } from \"./index\";\n\nexport const all = one;\n"),
    ];
    assert_eq!(
        project(&files).refuses(&["src/a.ts#one", "src/new.ts"]),
        "src/new.ts:1 has a one of its own."
    );
    let done = project(&files).check_symbol(&["src/a.ts#one", "src/through.ts"]).project;
    assert_eq!(done.read("src/through.ts"), "export const one = 1;\n\nexport const all = one;\n");
}

#[test]
fn a_type_that_a_decorator_reads_is_a_value() {
    let files = [
        ("src/tools.ts", "export const injectable = (it: unknown): void => void it;\n"),
        (
            "src/a.ts",
            "import { injectable } from \"./tools\";\n\nexport class Tracker {}\nexport class Plain {}\n\n@injectable\nexport class Service {\n  constructor(readonly tracker: Tracker, plain?: Plain | null) {\n    void plain;\n  }\n}\nconst field = (_it: unknown): any => () => {};\nconst label = 1;\nexport class Other {\n  @field(label) save() {}\n}\n",
        ),
    ];
    let config = tsconfig(
        r#""module": "esnext", "moduleResolution": "bundler", "isolatedModules": true, "experimentalDecorators": true, "emitDecoratorMetadata": true"#,
    );
    let project = project(&files);
    project.write("tsconfig.json", &config);
    let done = project.check_symbol(&["src/a.ts#Tracker,Plain", "src/new.ts"]).project;
    assert!(
        done.read("src/a.ts").contains(
            "import { Tracker } from \"./new\";\nimport type { Plain } from \"./new\";\n"
        )
    );
    let back = done.check_symbol(&["src/new.ts#Tracker", "src/a.ts"]).project;
    let text = back.read("src/a.ts");
    assert!(text.find("class Tracker") < text.find("class Service"), "{text}");
    let label = back.check_symbol(&["src/a.ts#label", "src/late.ts"]).project;
    let text = label.check_symbol(&["src/late.ts#label", "src/a.ts"]).project.read("src/a.ts");
    assert!(text.find("const label") < text.find("class Other"), "{text}");
}

#[test]
fn a_barrel_still_has_every_name() {
    let files = [
        ("src/a.ts", "export const one = 1;\nexport const two = 2;\n"),
        ("src/new.ts", "export const own = 0;\nexport const more = 0;\n"),
        ("src/some.ts", "export * from \"./a\";\nexport { own } from \"./new\";\n"),
        ("src/all.ts", "export * from \"./a\";\nexport * from \"./new\";\n"),
        ("src/hides.ts", "export * from \"./a\";\nexport const one = 3;\n"),
        (
            "src/uses.ts",
            "import { one } from \"./some\";\nimport { one as same } from \"./all\";\nimport { one as other } from \"./hides\";\n\nexport const sum = one + same + other;\n",
        ),
    ];
    let done = moved(&files, "src/a.ts#one", "src/new.ts");
    assert_eq!(
        done.read("src/some.ts"),
        "export * from \"./a\";\nexport { own, one } from \"./new\";\n"
    );
    assert_eq!(done.read("src/all.ts"), files[3].1);
    assert_eq!(done.read("src/hides.ts"), files[4].1);

    let files = [
        ("src/a.ts", "export const one = 1;\n"),
        ("src/new.ts", "export const own = 0;\n"),
        ("src/third.ts", "export const one = 3;\n"),
        ("src/index.ts", "export * from \"./new\";\nexport * from \"./third\";\n"),
    ];
    assert_eq!(
        project(&files).refuses(&["src/a.ts#one", "src/new.ts"]),
        "src/index.ts exports everything of src/new.ts and src/third.ts, and src/third.ts has a one too."
    );
    // The own name hides the other one, but not any more after the move.
    let files = [
        ("src/a.ts", "export * from \"./third\";\nexport const one = 1;\n"),
        ("src/third.ts", "export const one = 3;\n"),
    ];
    let hides = project(&files);
    assert_eq!(
        hides.refuses(&["src/a.ts#one", "src/new.ts"]),
        "src/a.ts exports everything of src/third.ts, and src/third.ts has a one too."
    );
    hides.check_symbol(&["src/a.ts#one", "src/new.ts", "--keep-export"]);
}

#[test]
fn a_place_that_can_not_follow_stops_the_move() {
    let files = [
        ("src/a.ts", "export const one = 1;\nexport const two = 2;\n"),
        ("src/member.ts", "import * as a from \"./a\";\n\nexport const one = a.one;\n"),
        ("src/whole.ts", "import * as a from \"./a\";\n\nexport const all = { ...a };\n"),
        ("src/late.ts", "export const load = () => import(\"./a\").then((it) => it.one);\n"),
        ("src/name.ts", "export * as names from \"./a\";\n"),
        ("src/user.ts", "import { one } from \"./a\";\n\nexport default one;\n"),
        ("src/index.ts", "export * from \"./a\";\n"),
    ];
    let project = project(&files);
    assert_eq!(
        project.refuses(&["src/a.ts#one", "src/new.ts"]),
        "not everybody can follow. src/late.ts:1 takes the whole module \"./a\". src/member.ts:3 takes it as a.one. src/name.ts:1 exports the whole module as names. And 1 more. With --keep-export, the old file still exports it, and these places stay as they are."
    );
    let moved = project.check_symbol(&["src/a.ts#one", "src/new.ts", "--keep-export"]);
    assert_eq!(moved.left_alone(), [""; 0]);
    assert_eq!(
        moved.project.read("src/a.ts"),
        "export { one } from \"./new\";\n\nexport const two = 2;\n"
    );
    assert_eq!(
        moved.project.read("src/user.ts"),
        "import { one } from \"./new\";\n\nexport default one;\n"
    );
    assert_eq!(moved.project.read("src/index.ts"), "export * from \"./a\";\n");
}

fn files_that_clash() -> [(&'static str, &'static str); 9] {
    [
        ("src/store.ts", "export class Store {\n  #save = 1;\n  get = () => this.#save;\n}\n"),
        (
            "src/a.ts",
            r#"import fs from "./fs";
import { one } from "./b";
export const load = () => fs;
const scale = 2;
const factor = () => scale;
export const total = (it: number) => it * factor();
export let count = 0;
export const add = () => ++count;
export const first = 1, second = 2;
export const url = () => import.meta.url;
export default function main() {}
export const clash = () => name;
export const more = 1;
export { more as most };
export const again = one;
"#,
        ),
        ("src/fs.ts", "export default 1;\n"),
        (
            "src/b.ts",
            "import { most } from \"./a\";\nconst fs = 1;\nconst name = \"\";\nexport const total = fs + name + most;\nexport const one = 1;\n",
        ),
        ("src/client.ts", "\"use client\";\n\nexport const own = 1;\n"),
        ("src/script.ts", "const shared = 1;\n"),
        ("src/page.vue", "<script setup lang=\"ts\">\nconst a = 1;\n</script>\n"),
        ("src/lib/index.ts", "export const lib = 1;\n"),
        ("dom.d.ts", "declare const name: string;\ninterface ImportMeta { url: string }\n"),
    ]
}

#[test]
fn a_move_that_would_change_the_code_is_refused() {
    let project = project(&files_that_clash());
    let check = |from: &str, to: &str, reason: &str| {
        assert_eq!(project.refuses(&[from, to]), reason, "{from} {to}");
    };
    for (names, to, reason) in [
        ("nothing", "src/new.ts", "src/a.ts doesn't declare nothing at its top level."),
        ("most", "src/new.ts", "src/a.ts exports most, but calls it more. Name src/a.ts#more."),
        ("one", "src/new.ts", "src/a.ts only imports one from \"./b\"."),
        (
            "main",
            "src/new.ts",
            "main is the default export of src/a.ts, and an import of that names no symbol.",
        ),
        ("count", "src/new.ts", "src/a.ts:8 gives count a new value. An import can't do that."),
        (
            "add",
            "src/new.ts",
            "src/a.ts:8 gives count a new value and stays there. An import can't do that.",
        ),
        ("first", "src/new.ts", "src/a.ts:9 declares second in the same statement."),
        (
            "url",
            "src/new.ts",
            "src/a.ts:10 uses `import.meta.url`, which says something else in another file.",
        ),
        (
            "total",
            "src/new.ts",
            "only the moved code uses scale, factor of src/a.ts. Move them together: codemap move src/a.ts#total,scale,factor src/new.ts",
        ),
        ("scale,factor,total", "src/b.ts", "src/b.ts:4 has a total of its own."),
        ("load", "src/b.ts", "the moved code uses fs of src/a.ts, but src/b.ts:2 has another fs."),
        (
            "clash",
            "src/b.ts",
            "src/a.ts:12 means the global name, but src/b.ts has a name of its own.",
        ),
        (
            "load",
            "src/client.ts",
            "src/a.ts starts with no such line, and src/client.ts with \"use client\".",
        ),
        (
            "load",
            "src/new.js",
            "src/a.ts and src/new.js are compiled in different ways, so the code can't just move.",
        ),
        (
            "load",
            "src/page.vue",
            "src/page.vue isn't a TypeScript or JavaScript file. A symbol only moves between two of them.",
        ),
        (
            "load",
            "src/lib.ts",
            "src/lib/index.ts is there, and an import can't tell the two files apart.",
        ),
        ("load", "src/a.ts", "it is in src/a.ts already."),
        (
            "load",
            "src/new.ts#save",
            "a symbol keeps its name. Move it to src/new.ts, and give it another name with `codemap rename`.",
        ),
        ("", "src/new.ts", "name what to move, such as src/a.ts#name."),
    ] {
        check(&format!("src/a.ts#{names}"), to, reason);
    }
}

#[test]
fn not_every_file_can_give_a_symbol_away() {
    let project = project(&files_that_clash());
    assert_eq!(
        project.refuses(&["src/script.ts#shared", "src/new.ts"]),
        "src/script.ts neither imports nor exports anything, so other files may use its names without an import.",
    );
    for name in ["save", "#save", "Store.save", "Store.#save"] {
        assert_eq!(
            project.refuses(&[&format!("src/store.ts#{name}"), "src/new.ts"]),
            "save is a member of Store in src/store.ts. Only a whole declaration can move, such as src/store.ts#Store."
        );
    }
    assert_eq!(
        project.refuses(&["src/fs.ts", "src/file.ts", "--keep-export"]),
        "--keep-export is for a symbol, such as src/a.ts#name."
    );
}

/// Runs the modules in Node, each as the first one.
fn printed(project: &Project, files: &[&str]) -> Vec<String> {
    let run = |file: &&str| {
        let output = Command::new("node").arg(file).current_dir(&project.root).output().unwrap();
        text(&output)
    };
    files.iter().map(run).collect()
}

#[test]
fn what_is_needed_while_loading_is_there() {
    let old = r#"import { log } from "./log.js";

export const rate = 2;
export function double(it) {
  return it * rate;
}
export const start = double(1);
export const triple = (it) => it * 3;
export const end = triple(rate);
export const table = [rate];
export const read = () => table;
export const lazy = () => read()[0] + end;
export class Box {
  static size = 4;
  half = rate / 2;
}
export const last = double(9);
export const later = () => last;
log(start, end, lazy(), new Box().half, Box.size);
"#;
    let files = [
        ("log.js", "export const log = (...all) => console.log(...all);\n"),
        ("a.js", old),
        (
            "b.js",
            "import { double } from \"./a.js\";\nimport { log } from \"./log.js\";\n\nexport const own = 5;\nlog(double(own));\n",
        ),
        (
            "c.js",
            "import { triple, Box } from \"./a.js\";\nimport { own } from \"./b.js\";\n\nconsole.log(triple(own), new Box());\n",
        ),
    ];
    // Without a tsconfig, only Node looks at them.
    let project =
        || Project::new(&[&[("package.json", r#"{ "type": "module" }"#)], &files[..]].concat());
    let refused = |names: &str, reason: &str| {
        let from = format!("a.js#{names}");
        let because = "The two files would import each other, so";
        let (place, symbol) = reason.split_once(" reads ").unwrap();
        let own = symbol.split(' ').next().unwrap();
        let reason =
            format!("{place}, and it reads {symbol}. {because} {own} may not be there yet.");
        assert_eq!(project().refuses(&[&from, "new.js"]), reason);
    };
    // `a.js` calls it while it loads, and `new.js` may be the first to load.
    refused("read,table", "a.js:12 is needed while a.js loads reads read of new.js");
    refused("Box", "a.js:19 is needed while a.js loads reads Box of new.js");
    refused("last", "a.js:5 is needed while new.js loads reads rate of a.js");
    assert_eq!(
        project().refuses(&["log.js#log", "b.js"]),
        "a.js:19 needs b.js while it loads, but that would import a.js too, in a circle."
    );
    let all = ["a.js", "b.js", "c.js"];
    for name in ["double", "rate", "triple"] {
        let project = project();
        let before = printed(&project, &all);
        let moved = project.check_symbol(&[&format!("a.js#{name}"), "new.js"]);
        assert_eq!(printed(&moved.project, &all), before, "{name}");
        assert!(!printed(&moved.project, &["new.js"])[0].contains("Error"), "{name}");
    }
}

#[test]
fn what_stands_around_the_code_comes_along() {
    let react = "declare module \"react\" {\n  const React: { createElement: unknown };\n  export default React;\n  export function forwardRef<T>(it: T): T;\n}\ndeclare namespace JSX { interface IntrinsicElements { [name: string]: unknown } }\n";
    let old = "\"use client\";\r\n// @ts-check\r\n/** @file Buttons. */\r\n\r\n// @ts-expect-error there are no types\r\nimport theme from 'theme'\r\nimport React, { forwardRef } from 'react'\r\nimport './a.css'\r\n\r\n// Section\r\n\r\n@sealed\r\nclass Inner {}\r\n// eslint-disable-next-line no-shadow\r\nexport const Button = forwardRef(() => <b class={theme.b}>{`one\r\ntwo`}</b>)\r\nfunction sealed(it: unknown) { console.log(it) }\r\nexport const all = [Inner]\r\n";
    let files = [
        ("react.d.ts", react),
        (
            "globals.d.ts",
            "declare const console: { log: (it: unknown) => void };\ndeclare module \"*.css\";\n",
        ),
        ("src/a.css", ".b { color: red; }\n"),
        ("src/a.tsx", old),
    ];
    let config =
        tsconfig(&STRICTEST.replace("\"preserve\"", "\"react\", \"experimentalDecorators\": true"));
    let write = |project: Project| {
        project.write("tsconfig.json", &config);
        project
    };
    let project = write(project(&files)).check_symbol(&["src/a.tsx#Button", "src/ui/button.tsx"]);
    assert_eq!(
        project.left_alone(),
        [
            "src/ui/button.tsx: forwardRef(() => <b class={theme.b}>{`one (it runs when this file loads now, not src/a.tsx)"
        ]
    );
    assert_eq!(
        project.project.read("src/ui/button.tsx"),
        "\"use client\";\r\n// @ts-check\r\n\r\n// @ts-expect-error there are no types\r\nimport theme from 'theme'\r\nimport React, { forwardRef } from 'react'\r\n\r\n// eslint-disable-next-line no-shadow\r\nexport const Button = forwardRef(() => <b class={theme.b}>{`one\r\ntwo`}</b>)\r\n"
    );
    assert_eq!(
        project.project.read("src/a.tsx"),
        "\"use client\";\r\n// @ts-check\r\n/** @file Buttons. */\r\n\r\nimport './a.css'\r\n\r\n// Section\r\n\r\n@sealed\r\nclass Inner {}\r\nfunction sealed(it: unknown) { console.log(it) }\r\nexport const all = [Inner]\r\n"
    );
    let moved =
        write(self::project(&files)).check_symbol(&["src/a.tsx#Inner,sealed", "src/inner.tsx"]);
    assert_eq!(
        moved.left_alone(),
        ["src/inner.tsx: @sealed (it runs when this file loads now, not src/a.tsx)"]
    );
    assert!(moved.project.read("src/inner.tsx").contains("@sealed\r\nexport class Inner {}"));
}

#[test]
fn every_other_way_to_name_the_module_is_corrected_or_listed() {
    let files = [
        (
            "src/a.js",
            "/** @typedef {{ a: 1 }} Kind */\nexport const one = () => 1;\nexport const two = 2;\n",
        ),
        (
            "src/page.vue",
            "<template>é {{ first }}</template>\n<script setup lang=\"ts\">\n  // é\n  import { one as first, two } from './a.js'\n  import { ref } from 'vue'\n</script>\n",
        ),
        (
            "src/a.test.js",
            "import { vi } from \"vitest\";\nimport { one } from \"./a.js\";\n\nvi.mock(\"./a.js\", () => ({ one: () => 2 }));\none();\n",
        ),
        (
            "src/two.test.js",
            "import { vi } from \"vitest\";\n\nvi.mock(\"./a.js\", () => ({ two: 2 }));\n",
        ),
        (
            "src/types.js",
            "/** @type {import(\"./a.js\").one} */\nexport const typed = () => 1;\n/** @type {import(\"./a.js\").Kind} */\nexport const kind = { a: 1 };\n",
        ),
        ("guide.md", "`one` is in `src/a.js`, and `src/a.js#ones` isn't.\nSee src/a.js#two.\n"),
        ("src/load.cjs", "const { one } = require(\"./a.js\");\nmodule.exports = one;\n"),
    ];
    let project = Project::new(&files);
    let moved = project.check_symbol(&["src/a.js#one", "src/lib/one.js"]);
    assert_eq!(
        moved.left_alone(),
        [
            "guide.md: `one` is in `src/a.js`, and `src/a.js#ones` isn't. (one is in src/lib/one.js now)",
            "src/a.test.js: ./a.js (one is in src/lib/one.js now, and this names src/a.js)",
        ]
    );
    let project = moved.project;
    assert_eq!(
        project.read("src/page.vue"),
        "<template>é {{ first }}</template>\n<script setup lang=\"ts\">\n  // é\n  import { two } from './a.js'\n  import { one as first } from './lib/one.js'\n  import { ref } from 'vue'\n</script>\n"
    );
    assert!(project.read("src/types.js").contains("import(\"./lib/one.js\").one"));
    assert!(project.read("src/types.js").contains("import(\"./a.js\").Kind"));
    assert_eq!(project.read("src/two.test.js"), files[3].1);
    assert!(project.read("src/load.cjs").starts_with("const { one } = require(\"./lib/one.js\");"));
}

#[test]
fn an_import_that_leaves_its_package_is_named() {
    let files = [
        (
            "packages/one/package.json",
            "{ \"name\": \"one\", \"dependencies\": { \"dep\": \"1\" } }\n",
        ),
        ("packages/two/package.json", "{ \"name\": \"two\" }\n"),
        (
            "packages/one/a.js",
            "import dep from \"dep\";\nimport { near } from \"./near.js\";\n\nexport const one = () => dep + near;\n",
        ),
        ("packages/one/near.js", "export const near = 1;\n"),
        ("packages/one/b.js", "import { one } from \"./a.js\";\n\nexport const all = one;\n"),
        ("packages/two/there.js", "export const there = 1;\n"),
    ];
    let moved =
        Project::new(&files).check_symbol(&["packages/one/a.js#one", "packages/two/there.js"]);
    assert_eq!(
        moved.left_alone(),
        [
            "packages/one/a.js: packages/one/a.js (nothing is left in this file)",
            "packages/one/b.js: ../two/there.js (it leads out of its package now)",
            "packages/two/there.js: ../one/near.js (it leads out of its package now)",
            "packages/two/there.js: dep (no package.json around the new place names dep)",
        ]
    );
}

#[test]
fn what_a_published_package_offers_is_named() {
    let files = [
        (
            "package.json",
            "{ \"name\": \"prices\", \"version\": \"1.0.0\", \"type\": \"module\", \"exports\": { \"./a\": \"./a.js\" } }\n",
        ),
        ("a.js", "export const one = 1;\nexport const two = 2;\n"),
    ];
    let moved = Project::new(&files).check_symbol(&["a.js#one", "new.js"]);
    assert_eq!(
        moved.left_alone(),
        [
            "package.json: prices/a (a.js is an entry of this package, so others may import one from it. --keep-export keeps that working)"
        ]
    );
    let moved = Project::new(&files).check_symbol(&["a.js#one", "new.js", "--keep-export"]);
    assert_eq!(moved.left_alone(), [""; 0]);
    // The code comes back to the line where it was handed on.
    assert_eq!(
        moved.project.read("a.js"),
        "export { one } from \"./new.js\";\n\nexport const two = 2;\n"
    );
    let back = moved.project.check_symbol(&["new.js#one", "a.js"]);
    assert_eq!(back.project.read("a.js"), "export const two = 2;\n\nexport const one = 1;\n");
}

#[test]
fn a_package_that_names_its_files_one_by_one_needs_a_new_name() {
    let files = [
        ("package.json", "{ \"workspaces\": [\"packages/*\"] }\n"),
        (
            "packages/ui/package.json",
            "{ \"name\": \"ui\", \"private\": true, \"exports\": { \"./button\": \"./button.js\" } }\n",
        ),
        ("packages/ui/button.js", "\"use client\";\n\nexport const button = () => 1;\n"),
        (
            "packages/web/package.json",
            "{ \"name\": \"web\", \"dependencies\": { \"ui\": \"*\" } }\n",
        ),
        ("packages/web/page.js", "import { button } from \"ui/button\";\n\nbutton();\n"),
    ];
    let project = Project::new(&files);
    assert_eq!(
        project.refuses(&["packages/ui/button.js#button", "packages/ui/new.js"]),
        "not everybody can follow. packages/web/page.js imports \"ui/button\", and for packages/ui/new.js a package.json would need such a name too. With --keep-export, the old file still exports it, and these places stay as they are."
    );
    let kept = ["packages/ui/button.js#button", "packages/ui/new.js", "--keep-export"];
    let project = project.check_symbol(&kept).project;
    assert_eq!(project.read("packages/web/page.js"), files[4].1);
    let handed_on = "\"use client\";\n\nexport { button } from \"./new.js\";\n";
    assert_eq!(project.read("packages/ui/button.js"), handed_on);
    let back = project.check_symbol(&["packages/ui/new.js#button", "packages/ui/button.js"]);
    assert_eq!(back.project.read("packages/ui/button.js"), files[2].1);
}

#[test]
fn a_file_can_lose_all_its_code() {
    let files =
        [("src/a.ts", "export const one = 1;\n"), ("src/b.ts", "import \"./a\";\nexport {};\n")];
    let done = project(&files).check_symbol(&["src/a.ts#one", "src/new.ts"]);
    assert_eq!(done.left_alone(), ["src/a.ts: src/a.ts (nothing is left in this file)"]);
    assert_eq!(done.project.read("src/a.ts"), "export {};\n");
    // The names of the others stay their own.
    let files = [
        ("src/a.ts", "export const one = 1;\nconst rest = 2;\nvoid rest;\n"),
        ("src/b.ts", "const rest = 1;\nexport { rest };\n"),
    ];
    let project = moved(&files, "src/a.ts#one", "src/new.ts");
    assert_eq!(project.read("src/a.ts"), "const rest = 2;\nvoid rest;\n\nexport {};\n");
}

#[test]
fn a_person_reads_what_happened_and_git_knows_it() {
    let files = [
        (".gitignore", ".codemap\nout\n"),
        (
            "src/a.ts",
            "const rate = 2;\nexport function price(text: string) {\n  const value = Number(text);\n  return value * rate;\n}\n\nexport const free = rate;\n",
        ),
        ("src/b.ts", "import { price } from \"./a\";\n\nexport const all = () => price(\"1\");\n"),
        ("src/other.ts", "export const other = 1;\n"),
    ];
    let project = Project::new(&files);
    git(&project, &["init", "-q"]);
    for (name, value) in [("user.name", "a"), ("user.email", "a@b.c"), ("commit.gpgsign", "false")]
    {
        git(&project, &["config", name, value]);
    }
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-qm", "all"]);
    let said = |args: &[&str]| {
        let output = project.run(&[&["move", "src/a.ts#price"], args].concat());
        let said = text(&output);
        said.split_once("move: ").map(|(_, said)| said.trim_ascii_end().to_owned()).unwrap()
    };
    assert_eq!(
        said(&["out/price.ts"]),
        "Git ignores out/price.ts, so the file would be lost there."
    );
    assert_eq!(
        said(&["src/price.ts"]),
        "would move price from src/a.ts to src/price.ts
move: would correct 2 imports in 2 files
  - src/a.ts:1 rate -> export rate
  - src/b.ts:1 import { price } from \"./a\"; -> import { price } from \"./price\";
move: nothing is left to check by hand.
Nothing was written. Add --yes to do it."
    );
    assert!(
        said(&["src/price.ts", "--yes"]).starts_with("moved price from src/a.ts to src/price.ts\n")
    );
    let changes = project.json(&["changes", "--json"]);
    assert_eq!(changes["declarations"]["moved"], 1);
    assert_eq!(
        (&changes["declarations"]["added"], &changes["declarations"]["removed"]),
        (&0.into(), &0.into())
    );
    let moved = changes["list"].as_array().unwrap().iter().find(|it| it["name"] == "price");
    assert_eq!(moved.unwrap()["moved_from"], "src/a.ts");

    git(&project, &["checkout", "-q", "."]);
    git(&project, &["clean", "-qfd"]);
    project.write("src/other.ts", "export const other = 2;\n");
    git(&project, &["add", "src/other.ts"]);
    said(&["src/price.ts", "--yes", "--commit", "move it"]);
    let last = git(&project, &["show", "--format=%s", "--name-status", "--no-renames"]);
    assert_eq!(last, "move it\n\nM\tsrc/a.ts\nM\tsrc/b.ts\nA\tsrc/price.ts\n");
    assert_eq!(git(&project, &["status", "--porcelain"]), "M  src/other.ts\n");
}
