//! `codemap move`, through the program. The compiler says whether it is right.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod compiled;

use std::fs;

use compiled::{Project, git, text, tsconfig};
use serde_json::Value;

/// What a move did, after a dry run that said the same.
struct Moved {
    project: Project,
    answer: Value,
}

impl Project {
    fn check_move(self, from: &str, to: &str) -> Moved {
        assert_eq!(self.compile(), "", "before the move");
        self.check_move_unchecked(from, to)
    }

    /// For a project that the compiler can't read.
    fn check_move_unchecked(self, from: &str, to: &str) -> Moved {
        let before = self.files();
        let mut dry = self.json(&["move", from, to, "--json"]);
        assert_eq!(self.files(), before, "a dry run writes nothing");
        let answer = self.json(&["move", from, to, "--json", "--yes"]);
        assert_eq!(answer["applied"], true, "{answer}");
        for field in ["mode", "applied"] {
            dry[field] = answer[field].clone();
        }
        assert_eq!(dry, answer, "a dry run says the same");
        let updated = self.links();
        assert!(self.run(&["--full"]).status.success());
        assert_eq!(updated, self.links(), "an updated index is a new one");
        Moved { project: self, answer }
    }
}

impl Moved {
    /// `file: after` for each import that changed.
    fn changed(&self) -> Vec<String> {
        let changed = self.answer["changed"].as_array().unwrap().iter();
        let text = |value: &Value| value.as_str().unwrap().to_owned();
        changed.map(|it| format!("{}: {}", text(&it["file_path"]), text(&it["after"]))).collect()
    }

    fn left_alone(&self) -> Vec<String> {
        let left = self.answer["left_alone"].as_array().unwrap().iter();
        left.map(|it| {
            let (path, text) = (it["file_path"].as_str().unwrap(), it["text"].as_str().unwrap());
            format!("{path}:{} {text}", it["line_start"])
        })
        .collect()
    }
}

/// Moves in a project that compiles before and after it, and that has nothing to
/// check by hand.
fn moved(files: &[(&str, &str)], from: &str, to: &str) -> Moved {
    let moved = moved_with_places(files, from, to);
    assert_eq!(moved.left_alone(), [""; 0]);
    moved
}

fn moved_with_places(files: &[(&str, &str)], from: &str, to: &str) -> Moved {
    let moved = Project::new(files).check_move(from, to);
    assert_eq!(moved.project.compile(), "", "after the move\n{}", moved.answer);
    moved
}

#[test]
fn every_import_of_a_file_follows_it() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        (
            "src/a.ts",
            "import { b } from './b';\nimport { c } from \"./deep/c\";\nexport const a = b + c;\nexport type A = number;\n",
        ),
        ("src/b.ts", "export const b = 1;\n"),
        ("src/deep/c.ts", "import type { A } from '../a';\nexport const c: A = 1;\n"),
        ("src/index.ts", "export * from './a';\nexport { a as again } from \"./a\";\n"),
        ("main.ts", "import { a } from './src/a';\nimport { again } from './src';\na + again;\n"),
    ];
    let moved = moved(&files, "src/a.ts", "src/lib/a.ts");
    assert_eq!(
        moved.changed(),
        [
            "main.ts: ./src/lib/a",
            "src/deep/c.ts: ../lib/a",
            "src/index.ts: ./lib/a",
            "src/index.ts: ./lib/a",
            "src/lib/a.ts: ../b",
            "src/lib/a.ts: ../deep/c",
        ]
    );
    assert_eq!(moved.left_alone(), [""; 0]);
    let a = moved.project.read("src/lib/a.ts");
    assert!(a.starts_with("import { b } from '../b';\nimport { c } from \"../deep/c\";\n"), "{a}");
    assert!(!moved.project.has("src/a.ts"));
}

#[test]
fn a_name_keeps_its_ending() {
    let config = tsconfig(
        r#""module": "nodenext", "rewriteRelativeImportExtensions": true, "jsx": "preserve""#,
    );
    let files = [
        ("tsconfig.json", &*config),
        ("package.json", "{ \"type\": \"module\" }\n"),
        ("src/a.ts", "import { b } from './b.ts';\nexport const a = b;\n"),
        ("src/b.ts", "export const b = 1;\n"),
        ("src/view.tsx", "export const view = 1;\n"),
        ("src/old.js", "export const old = 1;\n"),
        ("src/lib/index.ts", "export const lib = 1;\n"),
        (
            "src/uses.ts",
            "import { a } from './a.js';\nimport { a as same } from './a.ts';\nimport { view } from './view.js';\nimport { view as v } from './view.jsx';\nimport { old } from './old.js';\nimport { lib } from './lib/index.js';\na + same + view + v + old + lib;\n",
        ),
    ];
    let first = moved(&files, "src/a.ts", "src/new/a.ts");
    assert_eq!(
        first.changed(),
        ["src/new/a.ts: ../b.ts", "src/uses.ts: ./new/a.js", "src/uses.ts: ./new/a.ts"]
    );
    for (from, to, names) in [
        ("src/view.tsx", "view.tsx", ["../view.js", "../view.jsx"].as_slice()),
        ("src/old.js", "src/older.js", &["./older.js"]),
        ("src/lib/index.ts", "src/other/index.ts", &["./other/index.js"]),
        ("src/lib/index.ts", "src/lib.ts", &["./lib.js"]),
    ] {
        let expected: Vec<_> = names.iter().map(|name| format!("src/uses.ts: {name}")).collect();
        assert_eq!(moved(&files, from, to).changed(), expected, "{from} to {to}");
    }
}

#[test]
fn a_folder_stands_for_its_index() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        ("src/lib/index.ts", "export const lib = 1;\n"),
        (
            "src/lib/in.ts",
            "import { lib } from '.';\nimport { lib as same } from './index';\nlib + same;\n",
        ),
        ("src/lib/deep/in.ts", "import { lib } from '..';\nlib;\n"),
        (
            "src/main.ts",
            "import { lib } from './lib';\nimport { lib as same } from './lib/index';\nlib + same;\n",
        ),
        ("src/a.ts", "export const a = 1;\n"),
        ("src/use.ts", "import { a } from './a';\na;\n"),
    ];
    let to_folder = moved(&files, "src/lib/index.ts", "src/new/index.ts");
    assert_eq!(
        to_folder.changed(),
        [
            "src/lib/deep/in.ts: ../../new",
            "src/lib/in.ts: ../new",
            "src/lib/in.ts: ../new/index",
            "src/main.ts: ./new",
            "src/main.ts: ./new/index",
        ]
    );
    let to_file = moved(&files, "src/lib/index.ts", "src/lib/main.ts");
    assert_eq!(
        to_file.changed(),
        [
            "src/lib/deep/in.ts: ../main",
            "src/lib/in.ts: ./main",
            "src/lib/in.ts: ./main",
            "src/main.ts: ./lib/main",
            "src/main.ts: ./lib/main",
        ]
    );
    // `./a` leads to `a/index.ts` too.
    assert_eq!(moved(&files, "src/a.ts", "src/a/index.ts").changed(), [""; 0]);
}

#[test]
fn a_new_neighbour_takes_no_import_away() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        ("src/lib/index.ts", "export const lib = 1;\n"),
        ("src/a.ts", "export const a = 1;\n"),
        ("src/use.ts", "import { lib } from './lib';\nimport { a } from './a';\nlib + a;\n"),
    ];
    let moved = moved(&files, "src/a.ts", "src/lib.ts");
    assert_eq!(moved.changed(), ["src/use.ts: ./lib/index", "src/use.ts: ./lib"]);
}

#[test]
fn a_folder_with_the_name_of_a_file_is_not_the_file() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        ("src/App.ts", "export const app = 1;\n"),
        ("src/App.pan.ts", "import { app } from './App';\nexport const pan = app;\n"),
    ];
    let moved = moved(&files, "src/App.pan.ts", "src/App/pan.ts");
    assert_eq!(moved.changed(), ["src/App/pan.ts: ../App"]);
}

#[test]
fn a_file_goes_there_and_back() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        ("src/a.ts", "import { b } from './b';\nexport const a = b;\n"),
        (
            "src/b.ts",
            "import type { a } from './a';\nexport const b = 1;\nexport type B = typeof a;\n",
        ),
    ];
    let there = moved(&files, "src/a.ts", "a.ts");
    let back = there.project.check_move("a.ts", "src/a.ts");
    for (path, code) in files {
        assert_eq!(back.project.read(path), code, "{path}");
    }
}

#[test]
fn a_move_that_can_not_be_changes_nothing() {
    let files = [
        ("src/a.ts", "export const a = 1;\n"),
        ("src/b.ts", "import { a } from './a';\na;\n"),
        ("src/lib/c.ts", "export {};\n"),
        ("src/logo.svg", "<svg />\n"),
    ];
    let project = Project::new(&files);
    fs::create_dir(project.root.join(".git")).unwrap();
    let before = project.files();
    for (from, to, why) in [
        ("src/a.ts", "src/b.ts", "src/b.ts is there already."),
        ("src/a.ts", "src/lib", "src/lib is a folder. Did you mean src/lib/a.ts?"),
        ("src/a.ts", "src/a.ts", "src/a.ts is there already."),
        ("src/a.ts", "../a.ts", "path escapes project root."),
        ("src/a.ts", ".git/a.ts", ".git/a.ts: path targets Git metadata."),
        ("src/no.ts", "src/yes.ts", "src/no.ts: file missing."),
        (
            "src/logo.svg",
            "logo.svg",
            "src/logo.svg isn't in the index, so codemap can't say who uses it.",
        ),
    ] {
        let output = project.run(&["move", from, to, "--yes"]);
        let said = text(&output);
        assert!(!output.status.success() && said.contains("codemap move: "), "{said}");
        assert!(said.contains(why), "{from} to {to}: {said}");
        assert_eq!(project.files(), before);
    }
}

#[cfg(unix)]
#[test]
fn a_folder_that_nobody_may_write_to_stops_the_whole_move() {
    use std::os::unix::fs::PermissionsExt;
    let files = [
        ("src/a.ts", "export const a = 1;\n"),
        ("src/b.ts", "import { a } from './a';\na;\n"),
        ("locked/c.ts", "export {};\n"),
    ];
    let project = Project::new(&files);
    let before = project.files();
    let locked = project.root.join("locked");
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();
    let output = project.run(&["move", "src/a.ts", "locked/deep/a.ts", "--yes"]);
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    // Root may write everywhere.
    if !output.status.success() {
        assert!(text(&output).contains("No file was changed."), "{}", text(&output));
        assert_eq!(project.files(), before);
    }
}

#[test]
fn a_person_reads_the_same_as_a_program() {
    let files = [
        ("src/a.ts", "import './gone';\nexport const a = 1;\n"),
        ("src/b.ts", "import { a } from './a';\na;\n"),
    ];
    let project = Project::new(&files);
    let say = |args: &[&str]| String::from_utf8(project.run(args).stdout).unwrap();
    let said = say(&["move", "src/a.ts", "src/lib/"]);
    let expected = "move: would move src/a.ts to src/lib/a.ts
move: would correct 1 import in 1 file
  - src/b.ts:1 ./a -> ./lib/a
move: 1 place left alone, to check by hand:
  - src/lib/a.ts:1 ./gone (it leads to no file)
Nothing was written. Add --yes to do it.
";
    assert_eq!(said, expected);
    let said = say(&["move", "src/a.ts", "src/lib/", "--yes"]);
    let expected = expected
        .replace("would move", "moved")
        .replace("would correct", "corrected")
        .replace("Nothing was written. Add --yes to do it.\n", "");
    assert_eq!(said, expected);
}

#[test]
fn an_alias_stays_an_alias() {
    let config = tsconfig(
        r#""module": "esnext", "moduleResolution": "bundler", "paths": { "@/*": ["./src/*"], "@lib/*": ["./src/lib/*"], "$old": ["./src/old.ts"] }"#,
    );
    let files = [
        ("tsconfig.json", &*config),
        ("src/a.ts", "export const a = 1;\n"),
        ("src/lib/b.ts", "export const b = 1;\n"),
        ("src/old.ts", "export const old = 1;\n"),
        (
            "src/uses.ts",
            "import { a } from '@/a';\nimport { b } from '@lib/b';\nimport { b as same } from '@/lib/b.js';\na + b + same;\n",
        ),
        ("src/fixed.ts", "import { old } from '$old';\nold;\n"),
    ];
    for (from, to, names) in [
        ("src/a.ts", "src/new/a.ts", ["src/uses.ts: @/new/a"].as_slice()),
        ("src/uses.ts", "src/deep/uses.ts", &[]),
        ("src/lib/b.ts", "src/lib/c.ts", &["src/uses.ts: @lib/c", "src/uses.ts: @/lib/c.js"]),
        // `@lib` doesn't have it any more, `@` does.
        ("src/lib/b.ts", "src/b.ts", &["src/uses.ts: @/b", "src/uses.ts: @/b.js"]),
        // No alias leads out of `src`.
        ("src/a.ts", "a.ts", &["src/uses.ts: ../a"]),
    ] {
        assert_eq!(moved(&files, from, to).changed(), names, "{from} to {to}");
    }
    // The tsconfig has a line for this file, so that one has to change.
    let fixed = Project::new(&files).check_move("src/old.ts", "src/older.ts");
    assert_eq!(fixed.changed(), [""; 0]);
    let left = fixed.left_alone();
    assert!(left.contains(&"src/fixed.ts:1 $old".to_owned()), "{left:?}");
}

#[test]
fn a_private_name_of_a_package_stays_one() {
    let config = tsconfig(r#""module": "nodenext""#);
    let files = [
        ("tsconfig.json", &*config),
        (
            "package.json",
            "{ \"type\": \"module\", \"imports\": { \"#lib/*.js\": \"./src/lib/*.ts\", \"#one\": \"./src/one.ts\" } }\n",
        ),
        ("src/lib/a.ts", "export const a = 1;\n"),
        ("src/one.ts", "export const one = 1;\n"),
        ("src/uses.ts", "import { a } from '#lib/a.js';\na;\n"),
        ("src/fixed.ts", "import { one } from '#one';\none;\n"),
    ];
    let deeper = moved(&files, "src/lib/a.ts", "src/lib/deep/b.ts");
    assert_eq!(deeper.changed(), ["src/uses.ts: #lib/deep/b.js"]);
    assert_eq!(moved(&files, "src/lib/a.ts", "src/a.ts").changed(), ["src/uses.ts: ./a.js"]);
    let fixed = Project::new(&files).check_move("src/one.ts", "src/two.ts");
    assert!(fixed.left_alone().contains(&"src/fixed.ts:1 #one".to_owned()));
}

#[cfg(unix)]
#[test]
fn a_package_of_the_project_keeps_its_name() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        ("package.json", "{ \"workspaces\": [\"packages/*\"] }\n"),
        (
            "packages/core/package.json",
            "{ \"name\": \"@app/core\", \"exports\": { \".\": \"./src/index.ts\", \"./*\": \"./src/*.ts\" } }\n",
        ),
        ("packages/core/src/index.ts", "export * from './a';\n"),
        ("packages/core/src/a.ts", "export const a = 1;\n"),
        ("packages/plain/package.json", "{ \"name\": \"plain\", \"main\": \"./src/index.ts\" }\n"),
        ("packages/plain/src/index.ts", "export const plain = 1;\n"),
        ("packages/plain/src/b.ts", "export const b = 1;\n"),
        ("packages/plain/lib/c.ts", "export const c = 1;\n"),
        (
            "packages/app/package.json",
            "{ \"name\": \"app\", \"dependencies\": { \"@app/core\": \"*\", \"plain\": \"*\" } }\n",
        ),
        (
            "packages/app/src/main.ts",
            "import { a } from '@app/core/a';\nimport { a as same } from '@app/core';\nimport { plain } from 'plain';\nimport { b } from 'plain/src/b';\nimport { c } from 'plain/lib/c';\na + same + plain + b + c;\n",
        ),
    ];
    let project = || {
        let project = Project::new(&files);
        fs::create_dir_all(project.root.join("node_modules/@app")).unwrap();
        for (name, folder) in [("@app/core", "core"), ("plain", "plain")] {
            let place = project.root.join("node_modules").join(name);
            std::os::unix::fs::symlink(project.root.join("packages").join(folder), place).unwrap();
        }
        project
    };
    let main = |name: &str| format!("packages/app/src/main.ts: {name}");
    for (from, to, names) in [
        (
            "packages/core/src/a.ts",
            "packages/core/src/deep/a.ts",
            [main("@app/core/deep/a"), "packages/core/src/index.ts: ./deep/a".to_owned()]
                .as_slice(),
        ),
        ("packages/plain/src/b.ts", "packages/plain/b.ts", &[main("plain/b")]),
        ("packages/plain/lib", "packages/plain/src", &[main("plain/src/c")]),
        ("packages/app/src/main.ts", "packages/app/main.ts", &[]),
    ] {
        let moved = project().check_move(from, to);
        assert_eq!(moved.changed(), names, "{from} to {to}");
        assert_eq!(moved.project.compile(), "", "{from} to {to}");
    }
    let entry = project().check_move("packages/plain/src/index.ts", "packages/plain/src/main.ts");
    assert_eq!(entry.changed(), [""; 0]);
    assert!(entry.left_alone().contains(&"packages/app/src/main.ts:3 plain".to_owned()));
}

#[test]
fn every_way_to_name_a_module_is_corrected() {
    let config = tsconfig(r#""module": "nodenext""#);
    let files = [
        ("tsconfig.json", &*config),
        ("globals.d.ts", "declare const vi: any, jest: any, mock: any;\ndeclare function require(name: string): any;\ndeclare namespace require { function resolve(name: string): string; }\ndeclare class URL { constructor(path: string, base: string); }\ninterface ImportMeta { url: string; resolve(name: string): string; }\n"),
        ("src/a.cts", "export const a = 1;\nexport interface Known { b: 1 }\n"),
        ("src/lone.d.ts", "declare const lone: number;\n"),
        (
            "src/common.cts",
            "import whole = require('./a.cjs');\nconst { a } = require(`./a.cjs`);\nrequire.resolve(\"./a.cjs\");\nwhole.a + a;\n",
        ),
        (
            "src/tests.mts",
            "/// <reference path=\"./lone.d.ts\" />\nimport type { Known } from './a.cjs';
export type T = import('./a.cjs').Known | typeof import(\"./a.cjs\") | Known;
declare module './a.cjs' { interface Known { c?: 1 } }
vi.mock('./a.cjs', async () => ({ ...(await vi.importActual('./a.cjs')), a: 2 }));
jest.mock('./a.cjs'); jest.requireActual('./a.cjs'); jest.unmock('./a.cjs');
mock.module('./a.cjs', () => ({}));
export const load = () => import('./a.cjs');
new URL('./a.cts', import.meta.url); new URL('a.cts', import.meta.url); new URL('./a.cjs', import.meta.url);
import.meta.resolve('./a.cjs');
lone;
",
        ),
        (
            "src/docs.js",
            "/** @import { Known } from './a.cjs' */\n/**\n * @param {import(\"./a.cjs\").Known} known\n * @returns {Known}\n */\nexport const same = (known) => known;\n",
        ),
        ("src/texts.ts", "const text = './a.cjs';\ntext;\n// import './a.cjs'\nexport {};\n"),
    ];
    let moved = moved_with_places(&files, "src/a.cts", "src/lib/b.cts");
    assert_eq!(moved.left_alone(), ["src/texts.ts:1 ./a.cjs", "src/texts.ts:3 ./a.cjs"]);
    assert_eq!(moved.project.read("src/texts.ts"), files[7].1);
    for (path, text) in &files[4..7] {
        let expected = text.replace("a.cjs", "lib/b.cjs").replace("a.cts", "lib/b.cts");
        assert_eq!(moved.project.read(path), expected, "{path}");
    }
    let tests = files[5]
        .1
        .replace("./a.c", "../a.c")
        .replace("'a.c", "'../a.c")
        .replace("./lone", "../lone");
    let itself = Project::new(&files).check_move("src/tests.mts", "src/deep/tests.mts");
    assert_eq!(itself.project.read("src/deep/tests.mts"), tests);
    assert_eq!(itself.project.compile(), "");
}

#[test]
fn files_with_scripts_and_stylesheets_are_corrected() {
    let code =
        "import { a } from './a';\nimport b from \"./b.vue\";\nimport raw from './a.ts?raw';\n";
    let vue = format!(
        "<template>\n  <p>import x from './a'</p>\n</template>\n<script setup lang=\"ts\">\n{code}</script>\n"
    );
    let svelte = format!("<script>\n{code}</script>\n<p>{{a}}</p>\n");
    let astro = format!("---\n{code}---\n<p>{{a}}</p>\n");
    let mdx = format!("{code}\n# Text\n\n`import './a'`\n");
    let files = [
        ("src/a.ts", "export const a = 1;\n"),
        ("src/b.vue", "<template><p /></template>\n"),
        ("src/view.vue", &*vue),
        ("src/view.svelte", &svelte),
        ("src/view.astro", &astro),
        ("src/view.mdx", &mdx),
        ("src/base.css", "a { color: red }\n"),
        (
            "src/all.css",
            "@import './base.css';\n@import url(base.css) screen;\n@import url(\"./base.css\");\n",
        ),
    ];
    let moved = Project::new(&files).check_move("src/a.ts", "src/lib/a.ts");
    for (path, text) in &files[2..6] {
        let expected = text.replacen("from './a'", "from './lib/a'", 1);
        // In Vue, the first one is only a text.
        let expected = if *path == "src/view.vue" {
            text.replace("{ a } from './a'", "{ a } from './lib/a'")
        } else {
            expected
        };
        let expected = expected.replace("./a.ts?raw", "./lib/a.ts?raw");
        assert_eq!(moved.project.read(path), expected, "{path}");
    }
    let vue = Project::new(&files).check_move("src/view.vue", "view.vue").project.read("view.vue");
    assert!(vue.contains("{ a } from './src/a'") && vue.contains("\"./src/b.vue\""), "{vue}");
    let moved = Project::new(&files).check_move("src/base.css", "src/my styles/it's.css");
    let expected = "@import './my styles/it\\'s.css';\n@import url(my\\ styles/it\\'s.css) screen;\n@import url(\"./my styles/it's.css\");\n";
    assert_eq!(moved.project.read("src/all.css"), expected);
    let moved = Project::new(&files).check_move("src/all.css", "styles/all.css");
    let expected = "@import '../src/base.css';\n@import url(../src/base.css) screen;\n@import url(\"../src/base.css\");\n";
    assert_eq!(moved.project.read("styles/all.css"), expected);
}

#[test]
fn a_text_that_is_put_together_is_left_alone() {
    let files = [
        ("src/a.ts", "export const a = 1;\n"),
        ("src/b.ts", "import('./' + 'a');\nnew URL('./a.ts', base);\nimport './a';\n"),
    ];
    let moved = Project::new(&files).check_move("src/a.ts", "src/c.ts");
    assert_eq!(moved.changed(), ["src/b.ts: ./c"]);
    assert_eq!(moved.left_alone(), ["src/b.ts:1 ./a", "src/b.ts:2 ./a.ts"]);
}

#[test]
fn a_path_that_is_no_import_is_named() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#).replace(
        "} }",
        "}, \"include\": [\"src\", \"scripts/**/*.ts\"], \"exclude\": [\"src/a.ts\"] }",
    );
    let files = [
        ("tsconfig.json", &*config),
        (
            "package.json",
            "{
  \"name\": \"it\",
  \"main\": \"./dist/a.js\",
  \"exports\": { \"./b\": \"./src/b.ts\" },
  \"bin\": \"src/a.ts\",
  \"files\": [\"src/*.ts\", \"src/b.ts\"],
  \"scripts\": { \"start\": \"node src/a.ts --watch\", \"other\": \"node other/src/a.ts src/a.test.ts\" }
}
",
        ),
        (".github/workflows/ci.yml", "on:\n  push:\n    paths: ['src/a.ts', 'src/**']\n"),
        ("vite.config.ts", "export default { entry: 'src/a.ts', input: './src/a', none: 'a' };\n"),
        ("docs/guide.md", "See [the start](../src/a.ts) and `src/a.ts`.\n\nNot https://x.y/src/a.ts.\n"),
        ("CHANGELOG.md", "- src/a.ts is new\n"),
        ("src/a.ts", "// src/a.ts\nimport { b } from './b';\nexport const a = b;\n"),
        ("src/b.ts", "export const b = 1;\n"),
        (
            "src/uses.ts",
            "import { a } from './a';
a;
export const path = './a.ts', word = 'a', other = 'x/src/a.ts';
export const load = (name: string) => import(`./${name}.ts`);
export const far = (name: string) => import('./deep/' + name);
",
        ),
        ("src/style.css", "a { background: url(../src/a.ts) }\n"),
    ];
    let moved = moved_with_places(&files, "src/a.ts", "lib/a.ts");
    let places = [
        ".github/workflows/ci.yml:3 src/**",
        ".github/workflows/ci.yml:3 src/a.ts",
        "docs/guide.md:1 ../src/a.ts",
        "docs/guide.md:1 src/a.ts",
        "lib/a.ts:1 src/a.ts",
        "package.json:3 ./dist/a.js",
        "package.json:5 src/a.ts",
        "package.json:6 src/*.ts",
        "package.json:7 src/a.ts",
        "src/style.css:1 ../src/a.ts",
        "src/uses.ts:3 ./a.ts",
        "src/uses.ts:4 ./${",
        "tsconfig.json:1 src",
        "tsconfig.json:1 src/a.ts",
        "vite.config.ts:1 ./src/a",
        "vite.config.ts:1 src/a.ts",
    ];
    assert_eq!(moved.left_alone(), places);
    let left = &moved.answer["left_alone"];
    let reason = |at: usize| left[at]["reason"].as_str().unwrap();
    assert_eq!(reason(0), "this pattern has src/a.ts today, and not lib/a.ts");
    assert_eq!(reason(1), "it names src/a.ts");
    assert_eq!(reason(5), "it names what a build makes of src/a.ts");
    assert_eq!(reason(11), "it may load src/a.ts by a path that is put together");
    assert_eq!(reason(12), "src/a.ts is in this folder today, and lib/a.ts isn't");
    assert_eq!(moved.answer["summary"]["left_alone"], places.len());
}

#[test]
fn what_a_moved_file_finds_from_its_folder_is_named() {
    let code = "import { helper } from './helper';
export const page = { templateUrl: './page.html', none: './nothing.html' };
export const text = helper(__dirname, '../data/list.json');
export const url = new URL('./page.html', import.meta.url), here = import.meta.url;
export const load = (name) => import(`./parts/${name}.js`);
";
    let files = [
        ("src/page.js", code),
        ("src/page.html", "<p></p>\n"),
        ("src/helper.js", "export const helper = String;\n"),
        ("data/list.json", "[]\n"),
        ("src/tests/setup.json", "{ \"extends\": \"../base.json\" }\n"),
        ("src/base.json", "{}\n"),
    ];
    let moved = Project::new(&files).check_move("src/page.js", "src/pages/page.js");
    assert_eq!(
        moved.changed(),
        ["src/pages/page.js: ../helper", "src/pages/page.js: ../page.html"]
    );
    let expected = [
        "src/pages/page.js:2 ./page.html",
        "src/pages/page.js:3 ../data/list.json",
        "src/pages/page.js:3 __dirname",
        "src/pages/page.js:4 import.meta.url",
        "src/pages/page.js:5 ./parts/${",
    ];
    assert_eq!(moved.left_alone(), expected);
    // In the same folder, all of them stay as they are.
    let same = Project::new(&files).check_move("src/page.js", "src/other.js");
    assert_eq!((same.changed().len(), same.left_alone().len()), (0, 0), "{}", same.answer);
}

#[test]
fn a_text_that_an_alias_leads_to_the_file_is_named() {
    let config = tsconfig(
        r#""module": "esnext", "moduleResolution": "bundler", "paths": { "@/*": ["./src/*"] }"#,
    );
    let files = [
        ("tsconfig.json", &*config),
        ("src/pages/home.ts", "export const home = 1;\n"),
        (
            "src/routes.ts",
            "export const routes = [{ file: '@/pages/home' }, { file: '@/pages/other' }];
export const load = (name: string) => import(`@/pages/${name}`);
export const none = (name: string) => import(`@/parts/${name}`);
",
        ),
    ];
    let moved = moved_with_places(&files, "src/pages/home.ts", "src/pages/start.ts");
    assert_eq!(moved.left_alone(), ["src/routes.ts:1 @/pages/home", "src/routes.ts:2 @/pages/"]);
}

#[cfg(unix)]
#[test]
fn a_link_to_the_file_is_named() {
    let files = [("src/a.ts", "export const a = 1;\n"), ("src/b.ts", "export {};\n")];
    let project = Project::new(&files);
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&project.root)
            .status()
            .unwrap()
            .success()
    );
    std::os::unix::fs::symlink("src/a.ts", project.root.join("link.ts")).unwrap();
    std::os::unix::fs::symlink("src/b.ts", project.root.join("other.ts")).unwrap();
    let moved = project.check_move("src/a.ts", "src/c.ts");
    assert_eq!(moved.left_alone(), ["link.ts:1 src/a.ts"]);
}

fn paths(project: &Project) -> Vec<String> {
    project.files().into_iter().map(|(path, _)| path).collect()
}

#[test]
fn texts_that_name_a_moved_file_are_listed() {
    let config = tsconfig(
        r#""module": "esnext", "moduleResolution": "bundler", "jsx": "preserve", "paths": { "@app/*": ["./src/*"] }"#,
    );
    let guide = "\
Use the logger, and never `logger` of another package.

```ts
import { log } from \"@app/lib/logger\";
import { log } from '@app/lib/logger.js';
import { more } from \"@app/lib/logger2\";
import { inner } from \"@app/lib/logger/inner\";
```

See @app/lib/logger. And https://npmjs.com/package/@app/lib/logger, my-@app/lib/logger.
[Line 1](src/lib/logger.ts#L1), old/src/lib/logger.ts
";
    let files = [
        ("tsconfig.json", &*config),
        ("src/lib/logger.ts", "export const log = 1;\n"),
        ("src/lib/logger2.ts", "export const more = 1;\n"),
        ("src/main.ts", "import { log } from '@app/lib/logger';\nlog;\n"),
        ("docs/guide.md", guide),
        (
            "docs/page.mdx",
            "import { log } from '@app/lib/logger';\n\nTake `@app/lib/logger`, {log}.\n",
        ),
        ("Dockerfile", "COPY src/lib/logger.ts /app/\n"),
        ("run.sh", "node ./src/lib/logger.ts\n"),
        (".github/workflows/ci.yml", "paths:\n  - src/lib/logger.ts\n"),
        ("settings.json", "{ \"load\": \"@app/lib/logger\" }\n"),
        (".gitignore", "built/\n"),
        ("built/notes.md", "@app/lib/logger\n"),
    ];
    let project = Project::new(&files);
    git(&project, &["init", "-q"]);
    let moved = project.check_move("src/lib/logger.ts", "src/lib/log/logger.ts");
    assert_eq!(
        moved.left_alone(),
        [
            ".github/workflows/ci.yml:2 src/lib/logger.ts",
            "Dockerfile:1 src/lib/logger.ts",
            "docs/guide.md:4 @app/lib/logger",
            "docs/guide.md:5 @app/lib/logger.js",
            "docs/guide.md:10 @app/lib/logger",
            "docs/guide.md:11 src/lib/logger.ts",
            "docs/page.mdx:3 @app/lib/logger",
            "run.sh:1 ./src/lib/logger.ts",
            "settings.json:1 @app/lib/logger",
        ]
    );
    assert_eq!(moved.project.read("docs/guide.md"), guide);
    assert_eq!(moved.answer["left_alone"][2]["reason"], "it names src/lib/logger.ts");
}

#[test]
fn texts_that_name_a_moved_folder_are_listed() {
    let config = tsconfig(
        r#""module": "esnext", "moduleResolution": "bundler", "paths": { "@app/*": ["./src/*"] }"#,
    );
    let files = [
        ("tsconfig.json", &*config),
        ("src/lib/index.ts", "export const all = 1;\n"),
        ("src/lib/deep/a.ts", "export const a = 1;\n"),
        ("src/main.ts", "import { a } from '@app/lib/deep/a';\na;\n"),
        (
            "guide.md",
            "All of `@app/lib`, @app/lib/deep/b.\nIn @app/lib/** too, not @app/library, lib or `src`.\n",
        ),
    ];
    let moved = Project::new(&files).check_move("src/lib", "src/core");
    let named = ["guide.md:1 @app/lib", "guide.md:1 @app/lib/deep/b", "guide.md:2 @app/lib/**"];
    assert_eq!(moved.left_alone(), named);
}

#[test]
fn a_name_that_two_packages_have_counts_where_it_leads_to_the_moved_file() {
    let config = tsconfig(
        r#""module": "esnext", "moduleResolution": "bundler", "paths": { "@/*": ["./*"] }"#,
    );
    let main = "import { a } from '@/lib/a';\na;\n";
    let files = [
        ("one/tsconfig.json", &*config),
        ("one/lib/a.ts", "export const a = 1;\n"),
        ("one/main.ts", main),
        ("one/README.md", "`@/lib/a`\n"),
        ("two/tsconfig.json", &*config),
        ("two/lib/a.ts", "export const a = 1;\n"),
        ("two/main.ts", main),
        ("two/README.md", "`@/lib/a`\n"),
        ("README.md", "`@/lib/a`\n"),
    ];
    let moved = Project::new(&files).check_move_unchecked("one/lib/a.ts", "one/lib/b.ts");
    assert_eq!(moved.changed(), ["one/main.ts: @/lib/b"]);
    assert_eq!(moved.left_alone(), ["one/README.md:1 @/lib/a"]);
}

#[test]
fn a_person_sees_the_first_places_and_how_many_there_are() {
    let guide = "src/a.ts\n".repeat(30);
    let files =
        [("src/a.ts", "export {};\n"), ("guide.md", &*guide), ("z.sh", "node ./src/a.ts\n")];
    let project = Project::new(&files);
    let said = text(&project.run(&["move", "src/a.ts", "src/b.ts", "--dry-run"]));
    assert!(said.contains("31 places left alone"), "{said}");
    assert!(said.contains("guide.md:19 ") && !said.contains("guide.md:20 "), "{said}");
    assert!(said.contains("  and 11 more. `--json` lists them all."), "{said}");
    assert!(said.contains("z.sh:1 ./src/a.ts") && !said.contains("nothing is left"), "{said}");
}

#[test]
fn a_folder_moves_with_everything_in_it() {
    let config =
        tsconfig(r#""module": "esnext", "moduleResolution": "bundler", "jsx": "preserve""#);
    let files = [
        ("tsconfig.json", &*config),
        (".gitignore", "*.log\nbuilt/\n"),
        ("src/old/index.ts", "export * from './a';\nexport { deep } from './in/deep';\n"),
        ("src/old/a.ts", "import { far } from '../far';\nexport const a = far;\n"),
        (
            "src/old/in/deep.ts",
            "import { a } from '../a';\nimport { a as same } from '..';\nexport const deep = a + same;\n",
        ),
        ("src/old/logo.svg", "<svg />\n"),
        ("src/old/.hidden", "x\n"),
        ("src/far.ts", "export const far = 1;\n"),
        (
            "src/main.ts",
            "import { a } from './old';\nimport { deep } from './old/in/deep';\na + deep;\n",
        ),
        ("docs.md", "See src/old/a.ts, src/older and `src/old`.\n"),
    ];
    let project = Project::new(&files);
    git(&project, &["init", "-q"]);
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-qm", "all"]);
    // Git doesn't know these, and nothing is in them.
    fs::create_dir_all(project.root.join("src/old/in/empty/deep")).unwrap();
    let moved = project.check_move("src/old", "lib/new");
    assert_eq!(moved.project.compile(), "");
    assert_eq!(
        moved.changed(),
        [
            "lib/new/a.ts: ../../src/far",
            "src/main.ts: ../lib/new",
            "src/main.ts: ../lib/new/in/deep"
        ]
    );
    assert_eq!(moved.left_alone(), ["docs.md:1 src/old", "docs.md:1 src/old/a.ts"]);
    let project = moved.project;
    let expected = [
        ".gitignore",
        "docs.md",
        "lib/new/.hidden",
        "lib/new/a.ts",
        "lib/new/in/deep.ts",
        "lib/new/index.ts",
        "lib/new/logo.svg",
        "src/far.ts",
        "src/main.ts",
        "tsconfig.json",
    ];
    assert_eq!(paths(&project), expected);
    assert!(!project.has("src/old"));
    git(&project, &["add", "-A"]);
    let status = git(&project, &["status", "--porcelain"]);
    let renamed = status.split('\n').filter(|line| line.starts_with('R')).count();
    // More than half of `a.ts` is another text.
    assert_eq!(renamed, 4, "{status}");

    // What Git ignores stays, and is named.
    project.write("lib/new/run.log", "x\n");
    project.write("lib/new/in/built/x.js", "export {};\n");
    let back = project.check_move("lib/new", "src/old");
    assert_eq!(back.left_alone(), ["lib/new/in/built:1 built", "lib/new/run.log:1 run.log"]);
    for (path, text) in files {
        assert_eq!(back.project.read(path), text, "{path}");
    }
    assert!(back.project.has("lib/new/in/built/x.js") && !back.project.has("lib/new/index.ts"));
}

#[test]
fn a_folder_that_has_no_place_does_not_move() {
    let files = [
        ("src/old/a.ts", "export const a = 1;\n"),
        ("src/old/b.ts", "export const b = 1;\n"),
        ("src/new/b.ts", "export const mine = 1;\n"),
        ("src/new/c.ts", "export {};\n"),
        ("built/x.ts", "export {};\n"),
        ("data/x.svg", "<svg />\n"),
        (".gitignore", "built\n"),
    ];
    let project = Project::new(&files);
    git(&project, &["init", "-q"]);
    git(&project, &["init", "-q", "inner"]);
    let before = project.files();
    for (from, to, why) in [
        ("src/old/a.ts", "inner/a.ts", "path belongs to another worktree or repository"),
        ("src/old", "src/new", "src/new/b.ts is there already."),
        ("src/old", "src/new/b.ts", "src/new/b.ts is there already."),
        ("src/old/a.ts", "src/new/b.ts/a.ts", "src/new/b.ts is a file, not a folder."),
        ("src/old", "built/old", "Git ignores built/old/a.ts, so the file would be lost there."),
        ("src/old/a.ts", "built/a.ts", "Git ignores built/a.ts, so the file would be lost there."),
        ("data", "src/data", "data has no file that codemap knows."),
        (".", "src/all", "the project itself can't be moved."),
    ] {
        let output = project.run(&["move", from, to, "--yes"]);
        let said = text(&output);
        assert!(!output.status.success() && said.contains(why), "{from} to {to}: {said}");
        assert_eq!(project.files(), before, "{from} to {to}");
    }
    // Git tracks this one although a rule ignores it.
    git(&project, &["add", "--force", "built/x.ts"]);
    let kept = project.check_move("built/x.ts", "src/built/x.ts");
    assert_eq!(kept.left_alone(), ["src/built/x.ts:1 x.ts"]);
    // Without this, Git and the index don't know it at its new place.
    git(&kept.project, &["add", "--force", "src/built/x.ts"]);
    let project = kept.project.check_move("src/built/x.ts", "built/x.ts").project;
    // The rule moves along.
    project.write("app/.gitignore", "public/*\n!public/b.ts\n");
    project.write("app/public/a.ts", "export {};\n");
    project.write("app/public/b.ts", "export {};\n");
    git(&project, &["add", "--force", "app"]);
    let moved = project.check_move("app", "web");
    assert_eq!(moved.left_alone(), ["web/public/a.ts:1 a.ts"]);
    let project = moved.project;
    // Every file has a free place beside those that are there.
    let merged = project.check_move("src/new/c.ts", "src/old/c.ts").project;
    let merged = merged.check_move("src/old", "src/new/old").project;
    assert!(merged.has("src/new/b.ts") && merged.has("src/new/old/b.ts") && !merged.has("src/old"));
    let inside = merged.check_move("src/new/old", "src/new/old/deep").project;
    assert!(inside.has("src/new/old/deep/a.ts") && !inside.has("src/new/old/a.ts"));
}

#[test]
fn a_name_can_change_only_its_case() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        ("src/Button.ts", "export const button = 1;\n"),
        (
            "src/Forms/Input.ts",
            "import { button } from '../Button';\nexport const input = button;\n",
        ),
        (
            "src/main.ts",
            "import { button } from './Button';\nimport { input } from './Forms/Input';\nbutton + input;\n",
        ),
    ];
    let file = moved(&files, "src/Button.ts", "src/button.ts");
    assert_eq!(file.changed(), ["src/Forms/Input.ts: ../button", "src/main.ts: ./button"]);
    assert!(paths(&file.project).contains(&"src/button.ts".to_owned()));
    let folder = moved(&files, "src/Forms", "src/forms");
    assert_eq!(folder.changed(), ["src/main.ts: ./forms/Input"]);
    assert!(paths(&folder.project).contains(&"src/forms/Input.ts".to_owned()));
}

#[cfg(unix)]
#[test]
fn a_package_moves_with_its_name() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        ("package.json", "{ \"workspaces\": [\"packages/*\", \"tools\"] }\n"),
        (
            "packages/core/package.json",
            "{ \"name\": \"@app/core\", \"main\": \"./src/index.ts\" }\n",
        ),
        (
            "packages/core/tsconfig.json",
            "{ \"extends\": \"../../tsconfig.json\", \"compilerOptions\": { \"paths\": { \"~/*\": [\"./src/*\"] } } }\n",
        ),
        ("packages/core/src/index.ts", "import { a } from '~/a';\nexport const core = a;\n"),
        ("packages/core/src/a.ts", "export const a = 1;\n"),
        (
            "packages/app/src/main.ts",
            "import { core } from '@app/core';\nimport { a } from '../../core/src/a';\ncore + a;\n",
        ),
    ];
    let project = Project::new(&files);
    let moved = project.check_move_unchecked("packages/core", "packages/base");
    assert_eq!(moved.changed(), ["packages/app/src/main.ts: ../../base/src/a"]);
    assert_eq!(moved.left_alone(), [""; 0]);
}

/// A repository with one commit, whose settings let the program commit too.
fn repository(files: &[(&str, &str)]) -> Project {
    let project = Project::new(files);
    git(&project, &["init", "-q"]);
    for (name, value) in [("user.name", "a"), ("user.email", "a@b.c"), ("commit.gpgsign", "false")]
    {
        git(&project, &["config", name, value]);
    }
    git(&project, &["add", "-A"]);
    git(&project, &["commit", "-qm", "all"]);
    project
}

#[test]
fn a_move_can_be_committed_alone() {
    let files = [
        (".gitignore", ".codemap\n"),
        ("src/Old.ts", "export const old = 1;\nexport const more = 2;\nexport const last = 3;\n"),
        ("src/uses.ts", "import { old } from './Old';\nold;\n"),
        ("src/other.ts", "export const other = 1;\n"),
        ("src/new.ts", "export {};\n"),
    ];
    let project = repository(&files);
    project.write("src/other.ts", "export const other = 2;\n");
    git(&project, &["add", "src/other.ts"]);
    let last =
        |project: &Project| git(project, &["show", "--format=%s", "--name-status", "--no-renames"]);

    let output = project.run(&["move", "src/Old.ts", "lib/old.ts", "--yes", "--commit", "move it"]);
    assert!(output.status.success(), "{}", text(&output));
    assert_eq!(last(&project), "move it\n\nA\tlib/old.ts\nD\tsrc/Old.ts\nM\tsrc/uses.ts\n");
    assert_eq!(git(&project, &["status", "--porcelain"]), "M  src/other.ts\n");

    // A change of somebody else would be in the commit.
    project.write("src/uses.ts", "import { old } from '../lib/old';\nold + 1;\n");
    let before = project.files();
    for more in [&["--yes"][..], &["--dry-run"]] {
        let args = [&["move", "lib/old.ts", "src/old.ts", "--commit", "again"], more].concat();
        let said = text(&project.run(&args));
        assert!(said.contains("codemap move: ") && said.contains("uncommitted changes"), "{said}");
        assert!(said.contains("src/uses.ts"), "{said}");
        assert_eq!(project.files(), before);
    }

    // Git doesn't know this file yet, so there is no old one to take away.
    let project = repository(&files);
    project.write("src/fresh.ts", "export const fresh = 1;\n");
    let args = ["move", "src/fresh.ts", "src/later.ts", "--yes", "--commit", "fresh"];
    assert!(project.run(&args).status.success());
    assert_eq!(last(&project), "fresh\n\nA\tsrc/later.ts\n");
}

#[test]
fn a_name_that_changes_its_case_can_be_committed() {
    let files = [
        (".gitignore", ".codemap\n"),
        ("src/Button.ts", "export const button = 1;\n"),
        ("src/uses.ts", "import { button } from './Button';\nbutton;\n"),
        ("src/other.ts", "export const other = 1;\n"),
    ];
    let args = ["move", "src/Button.ts", "src/button.ts", "--yes", "--commit", "case"];
    let project = repository(&files);
    let output = project.run(&args);
    assert!(output.status.success(), "{}", text(&output));
    let tracked = git(&project, &["ls-tree", "-r", "--name-only", "HEAD"]);
    assert_eq!(tracked, ".gitignore\nsrc/button.ts\nsrc/other.ts\nsrc/uses.ts\n");
    assert_eq!(git(&project, &["status", "--porcelain"]), "");

    let project = repository(&files);
    project.write("src/other.ts", "export const other = 2;\n");
    git(&project, &["add", "src/other.ts"]);
    let said = text(&project.run(&args));
    assert!(said.contains("while other changes are staged"), "{said}");
    assert_eq!(project.read("src/uses.ts"), files[2].1);
}

#[test]
fn what_still_leads_to_the_files_is_not_named() {
    let files = [
        ("package.json", "{ \"workspaces\": [\"packages/*\"] }\n"),
        (
            "packages/core/package.json",
            "{ \"name\": \"@app/core\", \"exports\": \"./src/index.ts\" }\n",
        ),
        (
            "packages/core/tsconfig.json",
            "{ \"include\": [\"src/**/*\", \"./tests/*.ts\"], \"exclude\": [\"src\"] }\n",
        ),
        ("packages/core/src/index.ts", "export const core = 1;\n"),
        ("packages/core/tests/a.ts", "export {};\n"),
        ("scripts/build.js", "export const all = ['@app/core', 'packages/core'];\n"),
    ];
    let project = Project::new(&files);
    let said = text(&project.run(&["move", "packages/core", "packages/base"]));
    assert!(said.contains("move: would move packages/core to packages/base, 4 files\n"), "{said}");
    let moved = project.check_move("packages/core", "packages/base");
    assert_eq!(moved.left_alone(), ["scripts/build.js:1 packages/core"]);
}

const WITH_PYTHON: (&str, &str) = (".codemap/config.json", "{ \"python\": true }\n");

/// Moves files in Python, and gives the lines that changed.
fn move_python(files: &[(&str, &str)], from: &str, to: &str) -> (Vec<String>, Vec<String>) {
    let files = [files, &[WITH_PYTHON]].concat();
    let moved = Project::new(&files).check_move(from, to);
    let mut lines = Vec::new();
    for (path, before) in files {
        let from = moved.answer["moved"].as_array().unwrap().iter().find(|it| it["from"] == path);
        let place = from.map_or(path, |it| it["to"].as_str().unwrap());
        let after = moved.project.read(place);
        let before: Vec<&str> = before.split('\n').collect();
        let new = after.split('\n').filter(|line| !before.contains(line));
        lines.extend(new.map(|line| format!("{place}: {line}")));
    }
    let left = moved.left_alone();
    let back = moved.project.check_move(to, from);
    (lines, [left, back.left_alone()].concat())
}

#[test]
fn imports_in_python_are_corrected() {
    let files = [
        ("app/__init__.py", ""),
        ("app/main.py", "from .tools import run\nfrom . import tools\nimport os\n"),
        ("app/web/__init__.py", "from ..tools import (\n    run,\n)\n"),
        ("app/tools.py", "from .other import x\nfrom app import other\ndef run(): pass\n"),
        ("app/other.py", "x = 1\n"),
        (
            "tests/test_tools.py",
            "import app.tools as t\nfrom app.tools import run as go\ntry:\n    from app import tools  # here\nexcept ImportError: pass\n",
        ),
    ];
    let (changed, left) = move_python(&files, "app/tools.py", "app/lib/things.py");
    assert_eq!(
        changed,
        [
            "app/main.py: from .lib.things import run",
            "app/main.py: from .lib import things as tools",
            "app/web/__init__.py: from ..lib.things import (",
            "app/lib/things.py: from ..other import x",
            "tests/test_tools.py: import app.lib.things as t",
            "tests/test_tools.py: from app.lib.things import run as go",
            "tests/test_tools.py:     from app.lib import things as tools  # here",
        ]
    );
    assert_eq!(left, [""; 0]);
}

#[test]
fn a_module_leaves_an_import_with_others() {
    let files = [
        ("app/__init__.py", "one = 1\n"),
        ("app/a.py", ""),
        ("app/b.py", ""),
        ("app/c.py", ""),
        (
            "app/main.py",
            "from . import a, b, one\nfrom app import b as d, c\nif one:\n    from app import (\n        a,\n        b,\n    )\nif one: from app import a, b\n",
        ),
    ];
    let (changed, left) = move_python(&files, "app/b.py", "app/deep/b.py");
    assert_eq!(
        changed,
        [
            "app/main.py: from .deep import b",
            "app/main.py: from . import a, one",
            "app/main.py: from app.deep import b as d",
            "app/main.py: from app import c",
            "app/main.py:     from app.deep import b",
            "app/main.py:         ",
        ]
    );
    assert_eq!(left, ["app/main.py:8 app.b"]);

    let keyword =
        Project::new(&[&files[..], &[WITH_PYTHON]].concat()).check_move("app/c.py", "app/in/c.py");
    assert_eq!(keyword.left_alone(), ["app/main.py:2 app.c"]);
}

#[test]
fn a_package_of_python_moves() {
    let files = [
        (
            "pyproject.toml",
            "[project]\nname = \"shop\"\n[project.scripts]\nshop = \"shop.cart.main:run\"\n",
        ),
        ("src/shop/__init__.py", ""),
        ("src/shop/cart/__init__.py", "from .main import run\nfrom ..far import far\n"),
        (
            "src/shop/cart/main.py",
            "from shop.cart import other\nfrom . import other as same\ndef run(): pass\n",
        ),
        ("src/shop/cart/other.py", ""),
        ("src/shop/far.py", "far = 1\n"),
        (
            "tests/test_cart.py",
            "import shop.cart.main\nfrom shop.cart import run\nfrom shop import cart, far\npatch('shop.cart.main.run')\nshop.cart.main.run()\n",
        ),
        ("README.md", "Run `shop.cart.main`, not shop.cartoon.\n"),
    ];
    let files = [&files[..], &[WITH_PYTHON]].concat();
    let moved = Project::new(&files).check_move("src/shop/cart", "src/shop/sales/basket");
    let read = |path: &str| moved.project.read(path);
    let (start, main) = ("src/shop/sales/basket/__init__.py", "src/shop/sales/basket/main.py");
    assert_eq!(read(start), "from .main import run\nfrom ...far import far\n");
    let same =
        "from shop.sales.basket import other\nfrom . import other as same\ndef run(): pass\n";
    assert_eq!(read(main), same);
    assert_eq!(
        read("tests/test_cart.py"),
        "import shop.cart.main\nfrom shop.sales.basket import run\nfrom shop.sales import basket as cart\nfrom shop import far\npatch('shop.cart.main.run')\nshop.cart.main.run()\n"
    );
    assert_eq!(
        moved.left_alone(),
        [
            "README.md:1 shop.cart.main",
            "pyproject.toml:4 shop.cart.main",
            "tests/test_cart.py:1 shop.cart.main",
            "tests/test_cart.py:4 shop.cart.main",
        ]
    );
    let reason = moved.answer["left_alone"][2]["reason"].as_str().unwrap();
    assert_eq!(reason, "it should be shop.sales.basket.main, here and wherever the file uses it");
}

/// `import app.util` can be enough for `app.util.old.Warn`, if something else loads the
/// module. No import of the file names it.
#[test]
fn a_module_that_code_reaches_through_its_package() {
    let files = [
        ("app/__init__.py", ""),
        ("app/util/__init__.py", "from .old import Warn\n"),
        ("app/util/old.py", "class Warn: pass\nclass More: pass\n"),
        ("app/util/other.py", "old = 1\n"),
        (
            "tests/test_a.py",
            "import app.util\nfrom app import util as u\n\n\ndef test_a(x):\n    assert app.util.old.Warn\n    assert u.old.More\n    assert x.util.old, app.util.other.old\n",
        ),
        (
            "tests/test_b.py",
            "def test_b():\n    import app\n    return app.util.old.Warn\n\n\ndef test_c(app):\n    return app.util.old\n",
        ),
        ("tests/test_c.py", "import app.util.old\napp.util.old.Warn\n"),
        ("tests/test_d.py", "from app.util import old\nold.Warn\n"),
    ];
    let (changed, left) = move_python(&files, "app/util/old.py", "app/util/new.py");
    let expected = [
        "app/util/__init__.py: from .new import Warn",
        "tests/test_d.py: from app.util import new as old",
    ];
    assert_eq!(changed, expected);
    let expected = [
        "tests/test_a.py:6 app.util.old",
        "tests/test_a.py:7 u.old",
        "tests/test_b.py:3 app.util.old",
        "tests/test_c.py:1 app.util.old",
    ];
    assert_eq!(left[..4], expected);
    let files = [&files[..], &[WITH_PYTHON]].concat();
    let moved = Project::new(&files).check_move("app/util/old.py", "app/util/new.py");
    let reason = |at: usize| moved.answer["left_alone"][at]["reason"].as_str().unwrap();
    assert_eq!(reason(0), "its module is app.util.new now");
    let moved = Project::new(&files).check_move("app/util", "app/tools");
    assert_eq!(
        moved.left_alone(),
        [
            "tests/test_a.py:1 app.util",
            "tests/test_b.py:3 app.util.old",
            "tests/test_c.py:1 app.util.old",
        ]
    );
}

#[test]
fn a_module_of_python_comes_into_the_sources() {
    let files = [
        ("pyproject.toml", "[project]\nname = \"shop\"\n"),
        ("src/shop/__init__.py", "from . import far as far\n"),
        ("src/shop/far.py", ""),
        ("tests/helper.py", ""),
        ("tests/test_a.py", "from tests.helper import x\nfrom shop import far\n"),
    ];
    let (changed, _) = move_python(&files, "tests/helper.py", "src/shop/helper.py");
    assert_eq!(changed, ["tests/test_a.py: from shop.helper import x"]);
    let (changed, _) = move_python(&files, "src/shop/far.py", "src/shop/deep/far.py");
    assert_eq!(
        changed,
        [
            "src/shop/__init__.py: from .deep import far as far",
            "tests/test_a.py: from shop.deep import far"
        ]
    );
}

#[test]
fn a_script_of_python_gets_another_folder() {
    let files = [
        ("tools/run.py", "import helper\nimport helper as h, os\n"),
        ("tools/helper.py", ""),
        ("other/broken.py", "import helper\nx = (\n"),
        (
            "tests/conftest.py",
            "import os, sys\nsys.path.insert(0, os.path.join(os.path.dirname(__file__), 'apps'))\n",
        ),
        ("tests/apps/one/__init__.py", ""),
        ("tests/test_one.py", "from one import a\n"),
    ];
    let (changed, left) = move_python(&files, "tools/helper.py", "tools/lib/helper.py");
    let expected =
        ["tools/run.py: from lib import helper", "tools/run.py: import lib.helper as h, os"];
    assert_eq!((changed, left), (expected.map(str::to_owned).to_vec(), Vec::new()));
    let project = Project::new(&[&files[..], &[WITH_PYTHON]].concat());
    let there = project.check_move("tools/helper.py", "tools/other.py").project;
    assert!(there.read("tools/run.py").starts_with("import other as helper\n"));
    let back = there.check_move("tools/other.py", "tools/helper.py").project;
    assert!(back.read("tools/run.py").starts_with("import helper\n"));
    let (changed, left) = move_python(&files, "tests/apps/one", "tests/apps/two");
    assert_eq!(
        (changed, left),
        (vec!["tests/test_one.py: from two import a".to_owned()], Vec::new())
    );
}

#[test]
fn a_file_that_becomes_the_index_keeps_a_name() {
    let files = [
        ("src/a.ts", "export const a = 1;\n"),
        ("src/b.ts", "import { a } from './a';\na;\n"),
        ("src/deep/c.ts", "import { a } from '../a';\na;\n"),
        ("main.ts", "import { a } from './src/a';\na;\n"),
    ];
    let there = Project::new(&files).check_move("src/a.ts", "src/index.ts").project;
    assert!(there.read("src/b.ts").contains("'./index'"));
    assert!(there.read("src/deep/c.ts").contains("'../index'"));
    assert!(there.read("main.ts").contains("'./src'"));
    let back = there.check_move("src/index.ts", "src/a.ts").project;
    for (path, text) in files {
        assert_eq!(back.read(path), text);
    }
}

#[test]
fn a_way_to_a_folder_follows_it() {
    let files = [
        ("src/old/data/list.json", "[]\n"),
        (
            "src/old/in/a.js",
            "new URL('../data', import.meta.url);\nnew URL('../data/', import.meta.url);\nnew URL('../../far/', import.meta.url);\n",
        ),
        ("src/far/b.js", "new URL('../old/data', import.meta.url);\n"),
    ];
    let moved = Project::new(&files).check_move("src/old", "lib/new");
    let a = moved.project.read("lib/new/in/a.js");
    assert_eq!(a, files[1].1.replace("../../far/", "../../../src/far/"));
    assert_eq!(
        moved.project.read("src/far/b.js"),
        "new URL('../../lib/new/data', import.meta.url);\n"
    );
    assert_eq!(moved.left_alone(), [""; 0]);
}

#[test]
fn an_import_that_leaves_its_package_is_corrected_and_named() {
    let config = tsconfig(r#""module": "esnext", "moduleResolution": "bundler""#);
    let files = [
        ("tsconfig.json", &*config),
        ("one/package.json", "{ \"name\": \"one\" }\n"),
        (
            "one/a.ts",
            "import { b } from './b';\nimport { root } from '../root';\nexport const a = b + root;\n",
        ),
        ("one/b.ts", "export const b = 1;\n"),
        ("root.ts", "export const root = 1;\n"),
        ("two/package.json", "{ \"name\": \"two\" }\n"),
        ("two/c.ts", "export {};\n"),
    ];
    let moved = moved_with_places(&files, "one/a.ts", "two/a.ts");
    assert_eq!(moved.changed(), ["two/a.ts: ../one/b"]);
    assert_eq!(moved.left_alone(), ["two/a.ts:1 ../one/b"]);
    assert_eq!(moved.answer["left_alone"][0]["reason"], "it leads out of its package now");
}

#[test]
fn a_dependency_that_the_new_place_does_not_have_is_named() {
    let files = [
        ("one/package.json", "{ \"dependencies\": { \"lib\": \"1\", \"both\": \"1\" } }\n"),
        ("one/a.ts", "import 'lib/part';\nimport 'both';\nimport 'unknown';\nimport 'node:fs';\n"),
        ("two/package.json", "{ \"devDependencies\": { \"both\": \"1\" } }\n"),
    ];
    let moved = Project::new(&files).check_move("one/a.ts", "two/a.ts");
    assert_eq!(moved.left_alone(), ["two/a.ts:1 lib/part"]);
    let reason = "no package.json around the new place names lib";
    assert_eq!(moved.answer["left_alone"][0]["reason"], reason);
}

#[test]
fn an_import_by_an_alias_that_nobody_explains_is_named() {
    let files = [
        ("app/composables/time.ts", "export const time = 1;\n"),
        ("app/lib/index.ts", "export const lib = 1;\n"),
        (
            "app/a.ts",
            "import { time } from '~/composables/time';\nimport '~/composables/other';\nimport 'composables/time';\n",
        ),
        ("app/b.vue", "<script setup>\nconst lib = await import('@/lib');\n</script>\n"),
    ];
    let time = Project::new(&files).check_move("app/composables/time.ts", "app/time.ts");
    assert_eq!(time.left_alone(), ["app/a.ts:1 ~/composables/time"]);
    let lib = Project::new(&files).check_move("app/lib", "app/library");
    assert_eq!(lib.left_alone(), ["app/b.vue:2 @/lib"]);
}

#[cfg(unix)]
#[test]
fn links_in_a_folder_go_with_it() {
    use std::os::unix::fs::symlink;
    let files = [
        ("src/old/data/list.js", "export const list = 1;\n"),
        (
            "src/old/in/a.js",
            "import { list } from './near.js';\nimport { far } from './far.js';\nlist + far;\n",
        ),
        ("src/far.js", "export const far = 1;\n"),
    ];
    let project = Project::new(&files);
    git(&project, &["init", "-q"]);
    symlink("../data/list.js", project.root.join("src/old/in/near.js")).unwrap();
    symlink("../../far.js", project.root.join("src/old/in/far.js")).unwrap();
    let moved = project.check_move("src/old", "lib/deep/new");
    // The second link counts from its new folder, so it has to be made anew.
    assert_eq!(moved.changed(), ["lib/deep/new/in/a.js: ../../../../src/far.js"]);
    assert_eq!(moved.left_alone(), ["lib/deep/new/in/far.js:1 ../../far.js"]);
    assert!(moved.project.read("lib/deep/new/in/a.js").contains("'./near.js'"));
}
