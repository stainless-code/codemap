//! `codemap apply remove-export-keyword`, through the program. The compiler says
//! whether it is right.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod compiled;

use compiled::{Project, tsconfig};
use serde_json::Value;

const RECIPE: &str = "remove-export-keyword";

/// A project that compiles before and after, and `line reason` for each place
/// that was left alone.
fn unexport(files: &[(&str, &str)], options: &str, params: &[&str]) -> (Project, Vec<String>) {
    let project = Project::new(files);
    project.write("tsconfig.json", &tsconfig(options));
    assert_eq!(project.compile(), "", "before");
    let args = [&["apply", RECIPE, "--yes", "--force", "--json"], params].concat();
    let answer = project.json(&args);
    assert!(answer["conflicts"].as_array().is_some_and(Vec::is_empty), "{answer}");
    assert_eq!(project.compile(), "", "after\n{answer}");
    let left = answer["skipped_uses"].as_array().into_iter().flatten().map(|place| {
        let text = |name: &str| place[name].as_str().unwrap().to_owned();
        format!("{}:{} {}", text("file_path"), place["line_start"], text("reason"))
    });
    (project, left.collect())
}

const MODULES: &str = r#""module": "esnext", "moduleResolution": "bundler", "declaration": true"#;

#[test]
fn takes_the_word_away_from_what_nobody_imports() {
    let files = [
        (
            "src/a.ts",
            "export const used = 1;
export const alone = 2;
export function fn() { return alone; }
export async function later() {}
export class Klass { a = fn(); }
export abstract class Base {}
export type Type = number;
export interface Shape { a: Type }
export enum Kind { A }
export const enum Fixed { A }
export declare const ambient: number;
export const { x, y: [z] } = { x: 1, y: [2] };
	export  let spaced = 1;
",
        ),
        (
            "src/list.ts",
            "const a = 1, b = 2, c = 3, d = 4, e = 5;
type T = 1;
export { a, b as other, c };
export {
  d,
  e,
  type T,
};
",
        ),
        (
            "src/main.ts",
            "import { used } from './a';\nimport { a, e } from './list';\nused + a + e;\n",
        ),
    ];
    let (project, left) = unexport(&files, MODULES, &[]);
    assert_eq!(left, [""; 0]);
    let a = files[0].1.replace("export  let", "let").replace("export ", "");
    assert_eq!(project.read("src/a.ts"), a.replace("const used", "export const used"));
    let list = files[1].1.replace(", b as other, c }", " }").replace("  d,\n", "\n");
    assert_eq!(project.read("src/list.ts"), list.replace("  type T,\n", "\n"));
}

#[test]
fn a_file_without_an_export_stays_a_module() {
    let files = [
        ("src/a.ts", "export const name = 1;\n\n"),
        ("src/b.ts", "export const name = 2;\r\nname;"),
        ("src/c.ts", "const name = 3;\nexport { name };\n"),
        ("src/d.ts", "import { e } from './e';\nexport const name = e;\n"),
        ("src/e.ts", "export const e = 1;\n"),
        ("src/main.ts", "import './a';\nimport './b';\nimport './c';\nimport './d';\n"),
    ];
    let (project, _) = unexport(&files, MODULES, &[]);
    assert_eq!(project.read("src/a.ts"), "const name = 1;\n\nexport {};\n\n");
    assert_eq!(project.read("src/b.ts"), "const name = 2;\r\nname;\r\n\r\nexport {};");
    assert_eq!(project.read("src/c.ts"), "const name = 3;\nexport {};\n");
    assert_eq!(project.read("src/d.ts"), "import { e } from './e';\nconst name = e;\n");
}

#[test]
fn a_type_that_another_export_needs_stays() {
    let files = [
        (
            "src/a.ts",
            "export interface Options { deep: Deep }
export interface Deep { a: 1 }
interface Hidden { through: Through }
export type Through = { b: 1 };
export type Body = { c: 1 };
export class Made { d = 1; }
export type Key = 'k';
export function make(options: Options, hidden?: Hidden) { const body: Body = { c: 1 }; void body; return new Made(); }
export function typed(): number { const key: Key = 'k'; return key.length; }
",
        ),
        ("src/b.ts", "import { make, typed } from './a';\nexport const made = make({ deep: { a: 1 } });\ntyped();\n"),
        ("src/main.ts", "import { made } from './b';\nmade;\n"),
    ];
    let (project, left) = unexport(&files, MODULES, &[]);
    let needs = "the type of another export needs it";
    let expected = [(1, "Options"), (2, "Deep"), (4, "Through"), (5, "Body"), (6, "Made")]
        .map(|(line, name)| format!("src/a.ts:{line} {name}: {needs}"));
    assert_eq!(left, expected);
    let a = project.read("src/a.ts");
    assert_eq!(a, files[0].1.replace("export type Key", "type Key"));
}

#[test]
fn says_why_an_export_stays() {
    let files = [
        ("package.json", "{ \"name\": \"offers\", \"exports\": \"./src/index.ts\" }\n"),
        ("src/index.ts", "export const offered = 1;\n"),
        ("vite.config.ts", "export const settings = 1;\n"),
        (
            "src/a.ts",
            "export interface Both { a: 1 }
export const Both = 1;
export function over(a: 1): void;
export function over(a: 2): void;
export function over(a: number) { a; }
export const one = 1, two = 2;
export const tested = 1;
export default over;
",
        ),
        ("src/a.test.ts", "import { tested } from './a';\ntested;\n"),
        ("src/main.ts", "import over, { one } from './a';\nimport './added';\nover(1);\none;\n"),
        ("src/added.ts", "export interface Added { a: 1 }\nexport const own = 1;\n"),
        ("src/adds.ts", "declare module './added' { interface Added { b?: 1 } }\nexport {};\n"),
        ("src/types.d.ts", "export interface Declared { a: 1 }\n"),
    ];
    let (project, left) = unexport(&files, MODULES, &[]);
    let expected = [
        "src/a.ts:1 Both: it is declared more than once",
        "src/a.ts:2 Both: it is declared more than once",
        "src/a.ts:3 over: it is declared more than once",
        "src/a.ts:4 over: it is declared more than once",
        "src/a.ts:5 over: it is declared more than once",
        "src/a.ts:6 two: it shares its `export` with one",
        "src/a.ts:7 tested: only tests import it",
        "src/added.ts:2 own: another file adds something to this module",
        "src/index.ts:1 offered: the package offers it",
        "src/types.d.ts:1 Declared: it is a file of declarations",
        "vite.config.ts:1 settings: a tool or a framework loads a file that exports it",
    ];
    assert_eq!(left, expected);
    for (path, code) in files {
        assert_eq!(project.read(path), code, "{path}");
    }
    let args = ["apply", RECIPE, "--yes", "--force", "--params", "include_test_only=true"];
    assert!(project.run(&args).status.success());
    assert!(project.read("src/a.ts").contains("\nconst tested = 1;\n"));
}

#[test]
fn what_nothing_uses_stays_where_that_is_an_error() {
    let options = format!("{MODULES}, \"noUnusedLocals\": true");
    let files = [
        (
            "src/a.ts",
            "export const alone = 1;\nexport const used = 2;\nexport const sum = () => used;\n",
        ),
        ("src/main.ts", "import { sum } from './a';\nsum();\n"),
    ];
    let (project, left) = unexport(&files, &options, &[]);
    assert_eq!(
        left,
        ["src/a.ts:1 alone: nothing uses it, which noUnusedLocals forbids. Delete it instead"]
    );
    assert!(project.read("src/a.ts").contains("\nconst used = 2;\n"));
}

#[test]
fn takes_one_file_or_folder() {
    let one = "export const a = 1;\n";
    let main = "import './a';\nimport './lib/b';\nimport './lib2/c';\n";
    let files =
        [("src/a.ts", one), ("src/lib/b.ts", one), ("src/lib2/c.ts", one), ("src/main.ts", main)];
    let (project, _) = unexport(&files, MODULES, &["--params", "in_file=src/lib"]);
    assert_eq!(project.read("src/a.ts"), one);
    assert_eq!(project.read("src/lib2/c.ts"), one);
    assert_eq!(project.read("src/lib/b.ts"), "const a = 1;\n\nexport {};\n");
    let rows =
        project.json(&["query", "--json", "--recipe", RECIPE, "--params", "in_file=src/a.ts"]);
    let rows: &Vec<Value> = rows.as_array().unwrap();
    assert_eq!((rows.len(), &rows[0]["before_pattern"]), (2, &"export ".into()));
    // Nobody knows what a file with a syntax error exports.
    let broken = "export const broken = ;\nexport const other = 1;\n";
    project.write("src/broken.ts", broken);
    assert!(project.run(&["apply", RECIPE, "--yes", "--force"]).status.success());
    assert_eq!(project.read("src/broken.ts"), broken);
}
