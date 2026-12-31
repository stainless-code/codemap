//! Commands that change files, through the program.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

use std::fs;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::Duration;

fn codemap(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codemap"));
    command
        .current_dir(root)
        .env_remove("CODEMAP_ROOT")
        .env_remove("CODEMAP_STATE_DIR")
        .args(["--root", root.to_str().unwrap()])
        .args(args);
    command
}

fn text(output: &Output) -> String {
    let all = [output.stdout.as_slice(), output.stderr.as_slice()].concat();
    String::from_utf8(all).unwrap()
}

fn read(root: &Path, file: &str) -> String {
    fs::read_to_string(root.join(file)).unwrap()
}

#[test]
fn a_rename_keeps_line_ends_marks_and_permissions() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    fs::write(root.join("lib.ts"), "\u{feff}export const old = 1;\r\nold;").unwrap();
    fs::write(root.join("use.ts"), "import { old } from \"./lib\";\n\nfoo('👍', old);\r\n")
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root.join("use.ts"), fs::Permissions::from_mode(0o754)).unwrap();
    }

    let first = codemap(root, &["rename", "old", "fresh", "--yes"]).output().unwrap();
    // The second one has to see what the first one wrote.
    let second = codemap(root, &["rename", "fresh", "last", "--yes"]).output().unwrap();

    for output in [first, second] {
        let text = text(&output);
        assert!(text.contains("modified 2 files, applied 4 rows."), "{text}");
    }
    assert_eq!(read(root, "lib.ts"), "\u{feff}export const last = 1;\r\nlast;");
    assert_eq!(read(root, "use.ts"), "import { last } from \"./lib\";\n\nfoo('👍', last);\r\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = root.join("use.ts").metadata().unwrap().permissions().mode();
        assert_eq!(mode & 0o7777, 0o754);
    }
}

#[test]
fn a_rename_that_is_killed_leaves_no_half_file() {
    const FILES: usize = 150;
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let rest = "// This line only makes the file longer.\n".repeat(2000);
    fs::write(root.join("lib.ts"), "export const old = 1;\n").unwrap();
    let before = format!("import {{ old }} from \"./lib\";\n{rest}old;\n");
    let after = before.replace("old", "fresh");
    for wait in [2, 5, 10, 20, 40, 80] {
        for index in 0..FILES {
            fs::write(root.join(format!("use{index}.ts")), &before).unwrap();
        }
        fs::write(root.join("lib.ts"), "export const old = 1;\n").unwrap();
        assert!(codemap(root, &["--full"]).output().unwrap().status.success());

        let mut run = codemap(root, &["rename", "old", "fresh", "--yes"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        // Until it writes, and then a little longer.
        while run.try_wait().unwrap().is_none() && !is_writing(root) {
            thread::sleep(Duration::from_millis(1));
        }
        thread::sleep(Duration::from_millis(wait));
        drop(run.kill());
        run.wait().unwrap();

        for index in 0..FILES {
            let text = read(root, &format!("use{index}.ts"));
            assert!(text == before || text == after, "use{index}.ts is broken");
        }
    }
}

fn is_writing(root: &Path) -> bool {
    let mut names = fs::read_dir(root).unwrap().map(|entry| entry.unwrap().file_name());
    names.any(|name| name.to_string_lossy().contains(".codemap-apply-"))
}

#[test]
fn a_recipe_runs_until_it_finds_nothing() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let recipes = root.join(".codemap/recipes");
    fs::create_dir_all(&recipes).unwrap();
    let step = |from: &str, to: &str| {
        format!(
            "SELECT file_path, line_start, '{from}' AS before_pattern, '{to}' AS after_pattern
             FROM symbols WHERE name = '{from}'"
        )
    };
    let sql = [step("one", "two"), step("two", "three")].join("\nUNION ALL\n");
    fs::write(recipes.join("steps.sql"), sql).unwrap();
    let about = "---\nactions:\n  - type: steps\n    auto_fixable: true\n---\n\nTwo steps.\n";
    fs::write(recipes.join("steps.md"), about).unwrap();
    fs::write(root.join("a.ts"), "export const one = 1;\n").unwrap();

    let run = |more: &[&str]| {
        let args = [&["apply", "steps", "--until-empty", "--yes"], more].concat();
        text(&codemap(root, &args).output().unwrap())
    };

    let said = run(&[]);
    assert!(said.contains("loop finished (3 passes, terminated_by=empty)"), "{said}");
    assert_eq!(read(root, "a.ts"), "export const three = 1;\n");
    // Both count the rows that were changed.
    for (more, rows) in [(&["--json"][..], 2), (&["--json", "--max-passes", "1"], 1)] {
        fs::write(root.join("a.ts"), "export const one = 1;\n").unwrap();
        let said = run(more);
        assert!(said.contains(&format!(r#""rows":{rows},"rows_applied":{rows},"#)), "{said}");
    }
}

fn write(root: &Path, files: &[(&str, &str)]) {
    for (path, code) in files {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, code).unwrap();
    }
}

/// What the compiler says, where the packages of the TypeScript version are
/// installed.
fn compile(root: &Path, files: &[(&str, &str)]) -> String {
    compile_as(root, files, "--module nodenext")
}

fn compile_as(root: &Path, files: &[(&str, &str)], module: &str) -> String {
    let tsc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../node_modules/.bin/tsc");
    if !tsc.exists() || cfg!(windows) {
        return String::new();
    }
    let options = format!("--noEmit --strict --allowJs --checkJs --target esnext {module}");
    let paths = files.iter().map(|(path, _)| path);
    let output =
        Command::new(tsc).current_dir(root).args(options.split(' ')).args(paths).output().unwrap();
    text(&output)
}

/// A project with these files, and what `rename <args>` says.
fn rename(files: &[(&str, &str)], args: &[&str]) -> (tempfile::TempDir, String) {
    let folder = tempfile::tempdir().unwrap();
    write(folder.path(), files);
    let args = [&["rename"], args, &["--yes"]].concat();
    let output = codemap(folder.path(), &args).output().unwrap();
    (folder, text(&output))
}

#[test]
fn a_rename_follows_imports_in_types() {
    let uses = "import type { Other } from './other';
export type A = import('./lib').Bar;
export type B = import(\"./index\").Bar<import('./lib').Bar<1>[]> & import('./other').Bar;
export type C = import('./lib')[\"Bar\"] | import(
  './index'
).Bar;
export type D = typeof import('./lib').Bar.key | import('./index').Renamed;
";
    let files = [
        ("lib.ts", "export interface Bar<T = 1> { key: T }\nexport const Bar = { key: 1 };\n"),
        ("index.ts", "export * from './lib';\nexport { Bar as Renamed } from './lib';\n"),
        ("other.ts", "export interface Bar { a: 1 }\nexport type Other = Bar;\n"),
        ("uses.ts", uses),
        ("docs.js", "/** @param {import('./index').Bar} a */\nexport const f = (a) => a;\n"),
        ("far.js", "/** @param {import('./other').Bar} a */\nexport const g = (a) => a;\n"),
    ];
    let (folder, said) = rename(&files, &["Bar", "Baz", "--define-in", "lib.ts"]);
    let expected =
        uses.replace(").Bar", ").Baz").replace("import('./other').Baz", "import('./other').Bar");
    assert_eq!(read(folder.path(), "uses.ts"), expected, "{said}");
    // An index with a text, and a comment: people look at them.
    assert!(said.contains("check by hand:\n  - docs.js:1\n  - uses.ts:4\n"), "{said}");
}

#[test]
fn a_rename_lists_names_in_quotes_behind_an_import_in_a_type() {
    let codes = [
        "export type T = typeof import(\"./lib\")[\"foo\"];",
        "export type T = (typeof import(\"./lib\"))[\"foo\"];",
        "export type T = Pick<typeof import(\"./lib\"), \"foo\">;",
        "type Lib = typeof import(\"./lib\");\nexport type T = Lib[\"foo\"];",
        "import type * as Lib from \"./lib\";\nexport type T = Pick<typeof Lib, \"foo\">;",
    ];
    for code in codes {
        let files = [("lib.ts", "export const foo = 1;\n"), ("use.ts", code)];
        let (_folder, said) = rename(&files, &["foo", "bar", "--define-in", "lib.ts"]);
        let line = code.matches('\n').count() + 1;
        let expected = format!("1 possible use not renamed — check by hand:\n  - use.ts:{line}");
        assert!(said.contains(&expected), "{code}\n{said}");
    }
    let other = "export type T = keyof typeof import(\"./lib\");\nexport type Other = \"baz\";\n";
    let files = [("lib.ts", "export const foo = 1;\n"), ("use.ts", other)];
    let (_folder, said) = rename(&files, &["foo", "bar", "--define-in", "lib.ts"]);
    assert!(!said.contains("check by hand"), "{said}");
}

#[test]
fn a_rename_refuses_a_name_that_is_a_word_in_one_place() {
    let words = "is a word of the language at a.ts:2";
    let cases = [
        ("let old;\nfor (old of []) {}", "async", words),
        ("type old = 1;\nlet a: old[];", "readonly", words),
        ("type old = 1;\nlet a: 1 | old;", "keyof", words),
        ("interface Old { a: 1 }\ntype B = Old;", "intrinsic", words),
        ("let a;\nfunction f<old extends 1>(b: old) {}", "declare", words),
        ("const old = 1;\nold as number;", "type", words),
        (
            "let old;\nfor (const a of old) async () => { for await (old of a); }",
            "async",
            "applied",
        ),
        ("const old = 1;\nexport { old as b };", "type", "applied"),
        ("const old = { a: 1 };\nfor (const b of [old]) ({ old });", "of", "applied"),
        ("function old() {}\nold();", "async", "applied"),
    ];
    for (code, name, expected) in cases {
        let old = if code.contains("Old") { "Old" } else { "old" };
        let (folder, said) = rename(&[("a.ts", code)], &[old, name]);
        assert!(said.contains(expected), "{code}: {said}");
        let is_changed = read(folder.path(), "a.ts") != code;
        assert_eq!(is_changed, expected == "applied", "{code}");
    }
}

#[test]
fn a_rename_leaves_no_old_name_in_an_export() {
    let files = [
        ("a.ts", "const foo = 1;\nexport { foo as foo };\nexport { foo as other };\n"),
        ("b.ts", "import { foo } from './a.js';\nexport { foo as foo };\n"),
        ("c.ts", "import { foo, other } from './a.js';\nfoo + other;\nexport * from './b.js';\n"),
        ("d.ts", "import { foo } from './c.js';\nfoo;\n"),
    ];
    let (folder, said) = rename(&files, &["foo", "bar"]);
    for (path, code) in files {
        let expected = code.replace("foo", "bar");
        assert_eq!(read(folder.path(), path), expected, "{said}");
    }
    assert_eq!(compile(folder.path(), &files), "");
}

#[test]
fn a_rename_lists_uses_behind_an_import_with_require() {
    let uses = "import a = require('./a.cjs');
a.foo();
const { foo } = a;
foo();
export let t: typeof a.foo;
import inner = a.foo;
export function f(a: { foo: 1 }) { return a.foo; }
export import b = require('./other.cjs');
b.foo();
inner();
";
    let files = [
        ("a.cts", "export function foo() {}\n"),
        ("other.cts", "export function foo() {}\n"),
        ("b.cts", uses),
        (
            "c.cts",
            "import { b } from './b.cjs';\nimport { d } from './d.cjs';\nb.foo(); d.foo();\n",
        ),
        ("d.cts", "export import d = require('./a.cjs');\n"),
    ];
    assert_eq!(compile_new(&files), "");
    let (folder, said) = rename(&files, &["foo", "bar", "--define-in", "a.cts"]);
    assert_eq!(read(folder.path(), "b.cts"), uses);
    let expected = "6 possible uses not renamed — check by hand:
  - b.cts:2\n  - b.cts:3\n  - b.cts:4\n  - b.cts:5\n  - b.cts:6\n  - c.cts:3\n";
    assert!(said.contains(expected), "{said}");
}

fn compile_new(files: &[(&str, &str)]) -> String {
    let folder = tempfile::tempdir().unwrap();
    write(folder.path(), files);
    compile(folder.path(), files)
}

#[test]
fn a_rename_follows_a_name_out_of_a_loaded_module() {
    let files = [
        ("a.cts", "export function foo() { return 1; }\n"),
        ("b.cjs", "const { foo } = require('./a.cjs');\nfoo();\nmodule.exports = { foo };\n"),
        (
            "c.mts",
            "export async function x() {\n  const { foo } = await import('./a.cjs');\n  return { foo };\n}\n",
        ),
        ("d.mts", "import('./a.cjs').then(({ foo = () => 2 }) => foo());\n"),
        ("e.mts", "let foo;\n({ foo } = await import('./a.cjs'));\nfoo();\nexport {};\n"),
    ];
    assert_eq!(compile_new(&files), "");
    let (folder, said) = rename(&files, &["foo", "bar"]);
    let root = folder.path();
    assert!(!said.contains("check by hand"), "{said}");
    assert_eq!(compile(root, &files), "");
    assert_eq!(
        read(root, "b.cjs"),
        "const { bar } = require('./a.cjs');\nbar();\nmodule.exports = { foo: bar };\n"
    );
    assert_eq!(
        read(root, "c.mts"),
        files[2].1.replace("{ foo };", "{ foo: bar };").replace("{ foo } ", "{ bar } ")
    );
    assert_eq!(read(root, "d.mts"), files[3].1.replace("foo", "bar"));
    assert_eq!(read(root, "e.mts"), files[4].1.replace("foo", "bar"));
}

#[test]
fn a_rename_leaves_a_name_alone_that_may_come_from_the_symbol() {
    let lib = "export function foo() {}\n";
    let cases = [
        ("const { foo } = require('./nowhere');\nfoo();\n", "2 possible uses"),
        ("const a = require('./a');\nconst { foo } = a;\nfoo();\n", "2 possible uses"),
        ("const { foo: foo } = require('./a');\nfoo();\n", "2 possible uses"),
    ];
    for (code, expected) in cases {
        let (folder, said) = rename(&[("a.ts", lib), ("b.js", code)], &["foo", "bar"]);
        assert!(said.contains(expected), "{code}: {said}");
        assert_eq!(read(folder.path(), "b.js"), code);
        assert_eq!(read(folder.path(), "a.ts"), lib.replace("foo", "bar"));
    }
    // Nobody but this file has the name.
    let own = "const { foo } = require('./nowhere');\nfoo();\n";
    let (folder, said) = rename(&[("b.js", own)], &["foo", "bar"]);
    assert_eq!(
        read(folder.path(), "b.js"),
        "const { foo: bar } = require('./nowhere');\nbar();\n",
        "{said}"
    );
    // Other files take it from here, so it can't be left alone.
    let passed_on = "export const { foo } = require('./nowhere');\n";
    let files =
        [("a.ts", lib), ("b.ts", passed_on), ("c.ts", "import { foo } from './b';\nfoo;\n")];
    let (folder, said) = rename(&files, &["foo", "bar"]);
    assert!(said.contains("b.ts:1") && said.contains("--define-in"), "{said}");
    assert_eq!(read(folder.path(), "a.ts"), lib);
}

/// A project with these files, and what `apply <recipe>` says.
fn apply(files: &[(&str, &str)], recipe: &str, params: &str) -> (tempfile::TempDir, String) {
    let folder = tempfile::tempdir().unwrap();
    write(folder.path(), files);
    let args = ["apply", recipe, "--params", params, "--yes", "--force"];
    let output = codemap(folder.path(), &args).output().unwrap();
    (folder, text(&output))
}

#[test]
fn a_migration_leaves_a_file_with_another_date_alone() {
    let old = "/** @deprecated */\nexport function now() { return 1; }\n";
    let own = "class Date { static now() { return 'x'; } }\nnow() + 1;\nexport { Date };\n";
    let files = [
        ("old.ts", &*format!("{old}{own}")),
        ("d.ts", "export class Date { static now() { return 'x'; } }\n"),
        (
            "a.ts",
            "import { Date } from './d.js';\nimport { now } from './old.js';\nnow() + 1; Date;\n",
        ),
        (
            "b.ts",
            "import * as Date from './d.js';\nimport * as old from './old.js';\nold.now() + 1; Date;\n",
        ),
        ("c.ts", "import { now } from './old.js';\nnow() + 1;\n"),
    ];
    assert_eq!(compile_new(&files), "");
    let (folder, said) = apply(&files, "migrate-deprecated", "symbol=now,replacement=Date.now");
    let root = folder.path();
    for (path, code) in &files[..4] {
        assert_eq!(read(root, path), *code, "{said}");
    }
    assert_eq!(read(root, "c.ts"), "import { now } from './old.js';\nDate.now() + 1;\n");
    for place in ["a.ts:3", "b.ts:3", "old.ts:4"] {
        assert!(said.contains(place), "{said}");
    }
    assert_eq!(compile(root, &files), "");
}

#[test]
fn a_migration_follows_an_object_that_the_file_of_the_symbol_imports_too() {
    let files = [
        ("clock.ts", "export const clock = { now: () => 1 };\n"),
        (
            "old.ts",
            "import { clock } from './clock.js';\n/** @deprecated */\nexport const now = () => clock.now();\nnow();\n",
        ),
        (
            "a.ts",
            "import { clock } from './clock.js';\nimport { now } from './old.js';\nnow(); clock;\n",
        ),
    ];
    let (folder, said) = apply(&files, "migrate-deprecated", "symbol=now,replacement=clock.now");
    assert_eq!(
        read(folder.path(), "old.ts"),
        files[1].1.replace("\nnow();", "\nclock.now();"),
        "{said}"
    );
    assert_eq!(read(folder.path(), "a.ts"), files[2].1.replace("\nnow();", "\nclock.now();"));
    assert_eq!(compile(folder.path(), &files), "");
}

#[test]
fn a_migration_needs_a_value_for_a_value_and_a_type_for_a_type() {
    let user =
        "import { now } from './index.js';\nimport { now as n } from './old.js';\nnow(); n();\n";
    let old =
        "/** @deprecated */\nexport function now() {}\nnow();\nexport interface later { a: 1 }\n";
    let index = "export { now, type later } from './old.js';\n";
    let files = [("old.ts", old), ("index.ts", index), ("a.ts", user)];
    let types = "/** @deprecated */\nexport interface Now { a: 1 }\nexport const Later = 1;\n";
    let user_of_types = "import type { Now } from './old.js';\nexport type A = Now;\n";
    let cases = [
        (&files[..], "symbol=now,replacement=later", ["a.ts:3", "old.ts:3"]),
        (
            &[("old.ts", types), ("a.ts", user_of_types)],
            "symbol=Now,replacement=Later",
            ["a.ts:1", "a.ts:2"],
        ),
    ];
    for (files, params, places) in cases {
        let (folder, said) = apply(files, "migrate-deprecated", params);
        for (path, code) in files {
            assert_eq!(read(folder.path(), path), *code, "{said}");
        }
        assert!(places.iter().all(|place| said.contains(place)), "{said}");
    }
    let both = old.replace("export interface", "export function later() {}\nexport interface");
    let files = [("old.ts", &*both), ("a.ts", "import { now } from './old.js';\nnow();\n")];
    let (folder, said) = apply(&files, "migrate-deprecated", "symbol=now,replacement=later");
    assert_eq!(
        read(folder.path(), "a.ts"),
        "import { later } from './old.js';\nlater();\n",
        "{said}"
    );
    assert_eq!(compile(folder.path(), &files), "");
}

#[test]
fn a_moved_module_is_listed_where_a_type_imports_it() {
    let code = "import { X } from 'old-lib';
export type A = import('old-lib').X;
export const b = () => import('old-lib');
import c = require('old-lib');
X; c;
";
    let params = "old_source=old-lib,new_source=new-lib";
    let (folder, said) = apply(&[("a.ts", code)], "migrate-import-source", params);
    let expected = code.replace("from 'old", "from 'new").replace("require('old", "require('new");
    assert_eq!(read(folder.path(), "a.ts"), expected);
    assert!(said.contains("check by hand:\n  - a.ts:2\n  - a.ts:3\n"), "{said}");
}

#[cfg(unix)]
#[test]
fn a_file_that_nobody_can_read_is_listed_with_the_reason() {
    use std::os::unix::fs::PermissionsExt;
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let old = "/** @deprecated */\nexport function old() {}\n";
    write(root, &[("a.ts", old), ("b.ts", "import { old } from './a';\nold();\n")]);
    fs::set_permissions(root.join("b.ts"), fs::Permissions::from_mode(0o000)).unwrap();
    // Nobody stops an administrator.
    if fs::read(root.join("b.ts")).is_ok() {
        return;
    }
    let commands = [
        &["rename", "old", "fresh", "--dry-run"][..],
        &["apply", "migrate-deprecated", "--params", "symbol=old,replacement=a.b", "--dry-run"],
    ];
    for args in commands {
        let said = text(&codemap(root, args).output().unwrap());
        let expected = "  - b.ts:1 (could not be read: permission denied)\n";
        assert!(said.contains(expected), "{said}");
    }
}

#[test]
fn in_file_means_this_file_or_this_folder() {
    const FILES: [&str; 4] = ["src/a_b/x.tsx", "src/axb/x.tsx", "src2/x.tsx", "src/a_b.tsx"];
    let cases = [
        ("src/a_b", &FILES[..1]),
        ("src/a_b/", &FILES[..1]),
        ("src2/x.tsx", &FILES[2..3]),
        ("src2/x", &[]),
        ("src", &[FILES[0], FILES[1], FILES[3]]),
    ];
    let code = "import { old } from 'lib';\nexport const a = <i title=\"\" />;\n";
    let recipes = [
        ("rename-preview", "old=a,new=fresh"),
        ("unused-imports", "include_type_only=1"),
        ("migrate-import-source", "old_source=lib,new_source=new-lib"),
        ("migrate-jsx-prop", "old_name=title,new_name=alt"),
        ("migrate-deprecated", "symbol=a,replacement=b.c,require_deprecated=false"),
    ];
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let deprecated = format!("{code}a;\n");
    write(root, &FILES.map(|path| (path, &*deprecated)));
    for (recipe, params) in recipes {
        for (in_file, expected) in cases {
            let params = format!("{params},in_file={in_file}");
            let args = ["apply", recipe, "--params", &params, "--dry-run", "--force", "--json"];
            let output = codemap(root, &args).output().unwrap();
            let answer: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            let files = answer["files"].as_array().unwrap().iter();
            let mut files: Vec<_> = files.map(|it| it["file_path"].as_str().unwrap()).collect();
            files.sort_unstable();
            let mut expected = expected.to_vec();
            expected.sort_unstable();
            assert_eq!(files, expected, "{recipe} {in_file}: {answer}");
        }
    }
}

#[test]
fn a_commit_has_only_the_files_of_the_run() {
    // Git would take this name for a pattern that fits `other.ts` too.
    let changed = if cfg!(windows) { "src/[a].ts" } else { "src/*.ts" };
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let git = |args: &[&str]| {
        let mut command = Command::new("git");
        for name in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
            command.env_remove(name);
        }
        let output = command.current_dir(root).args(args).output().unwrap();
        assert!(output.status.success(), "git {args:?}: {}", text(&output));
        text(&output)
    };
    git(&["init", "-q"]);
    for (name, value) in [("user.name", "a"), ("user.email", "a@b.c"), ("commit.gpgsign", "false")]
    {
        git(&["config", name, value]);
    }
    write(root, &[(changed, "export const old = 1;\n"), (".gitignore", ".codemap/\n")]);
    git(&["add", "-A"]);
    git(&["commit", "-qm", "first"]);
    write(root, &[("src/other.ts", "staged\n")]);
    git(&["add", "src/other.ts"]);
    write(root, &[("src/other.ts", "not staged\n")]);

    let output = codemap(root, &["rename", "old", "fresh", "--yes", "--commit", "second"])
        .env("GIT_DIR", root.join("nowhere"))
        .output()
        .unwrap();

    assert!(output.status.success(), "{}", text(&output));
    let files = ["show", "--name-only", "--format=%s", "-z", "HEAD"];
    assert_eq!(git(&files), format!("second\0\n{changed}\0"));
    assert_eq!(git(&["diff", "--cached", "--name-only"]), "src/other.ts\n");
    assert_eq!(git(&["show", ":src/other.ts"]), "staged\n");
    assert_eq!(read(root, "src/other.ts"), "not staged\n");
}

// Faults that other tools had, see `rust/tasks/lessons.md`.

#[test]
fn an_import_for_types_in_the_docs_of_javascript_stays() {
    let lib = "export class Box {}\nexport class Cup {}\nexport class Pot {}\nexport class Mug {}\nexport class Jar {}\nexport class Old {}\n";
    let code = "import { Box, Cup, Pot, Mug, Jar, Old } from './a.js';
/** Old
 * @type {Box} */
export const x = {};
/** @param {Array<Cup>} a
 * @returns {Promise<Pot>} Old */
export async function f(a) { return a[0]; }
f([]);
/** @typedef {{ a: { b: 1 }, c: Mug,
 *   d: Jar }} T */
";
    let files = [("a.js", lib), ("b.js", code)];
    let (folder, said) = apply(&files, "unused-imports", "include_type_only=1");
    assert_eq!(read(folder.path(), "b.js"), code.replace(", Old }", " }"), "{said}");
    assert_eq!(compile(folder.path(), &files), "");
}

#[test]
fn a_file_stays_a_module_without_its_imports() {
    let bundler = "--module esnext --moduleResolution bundler --moduleDetection auto";
    let own = [
        ("a.ts", "export const x = 1, z = 2;\n"),
        (
            "b.ts",
            "// first\nimport { x } from './a';\nimport {\n  z,\n} from './a';\ndeclare module './c' { interface C { b: 2 } }\ndeclare global { interface Window { my: 1 } }\n",
        ),
        ("c.ts", "import { x } from './a'\nexport interface C { a: 1 }\n"),
        (
            "d.ts",
            "import type { C } from './c';\nexport const f = (c: C, w: Window) => c.a + c.b + w.my;\n",
        ),
        ("e.ts", "import { x } from './a'\nconst name = 1;\n"),
    ];
    let (folder, said) = apply(&own, "unused-imports", "include_type_only=0");
    let root = folder.path();
    assert_eq!(compile_as(root, &own, bundler), "", "{said}");
    let changed = read(root, "b.ts");
    assert!(changed.starts_with("// first\nexport {};\n\n"), "{changed}");
    assert_eq!(read(root, "c.ts"), "\nexport interface C { a: 1 }\n");
    assert_eq!(read(root, "e.ts"), "export {}\nconst name = 1;\n");
}

/// The build may turn JSX into calls of `React`, and the code doesn't name it.
#[test]
fn react_stays_where_nobody_says_what_jsx_becomes() {
    let component = "import React, { useState } from \"react\";\nexport const C = () => <div />;\n";
    let settings = |options: &str| format!("{{ \"compilerOptions\": {{ {options} }} }}");
    let files = [
        ("bare/a.jsx", component),
        ("unsaid/tsconfig.json", &settings("\"strict\": true")),
        ("unsaid/a.tsx", component),
        ("classic/tsconfig.json", &settings("\"jsx\": \"react\"")),
        ("classic/a.tsx", component),
        ("automatic/tsconfig.json", &settings("\"jsx\": \"react-jsx\"")),
        ("automatic/a.tsx", component),
    ];
    let (folder, said) = apply(&files, "unused-imports", "include_type_only=0");
    for file in ["bare/a.jsx", "unsaid/a.tsx", "classic/a.tsx"] {
        let kept = read(folder.path(), file);
        assert!(kept.starts_with("import React from \"react\";\n"), "{file}: {kept}{said}");
    }
    let automatic = read(folder.path(), "automatic/a.tsx");
    assert!(!automatic.contains("React"), "{automatic}{said}");
}

#[test]
fn a_moved_module_is_listed_where_a_text_names_it() {
    let code = "import { a } from './old';
vi.mock('./old', () => ({ a: 2 }));
jest.unmock('./old');
const b = jest.requireActual<typeof import('./old')>('./old');
const c = require.resolve('./old');
const d = new URL('./old', import.meta.url);
export type {} from './old';
const no = ['./old', f('./old'), './older'];
a;
declare module './old' {}
";
    let files = [
        ("b.test.ts", code),
        ("c.ts", "vi.doMock(`./old`);\n"),
        ("old.ts", "export const a = 1;\n"),
    ];
    let (folder, said) =
        apply(&files, "migrate-import-source", "old_source=./old,new_source=./new");
    assert_eq!(read(folder.path(), "b.test.ts"), code.replacen("./old", "./new", 1));
    let lines = [2, 3, 4, 5, 6, 7, 10].map(|line| format!("  - b.test.ts:{line}\n")).concat();
    assert!(said.contains(&format!("by hand:\n{lines}  - c.ts:1\n")), "{said}");
}

#[test]
fn a_rename_names_the_other_half_of_a_declaration_file() {
    let files = [
        ("lib/x.d.ts", "export function listen(): void;\nexport function other(): void;\n"),
        (
            "lib/x.js",
            "export function listen() {}\nexport function other() { const listen = 1; }\n",
        ),
        ("index.d.ts", "export { listen } from './lib/x.js';\n"),
        ("index.js", "export { listen } from './lib/x.js';\n"),
        ("use.ts", "import { listen } from './index.js';\nlisten();\n"),
    ];
    for (one, other) in [("lib/x.d.ts", "lib/x.js"), ("lib/x.js", "lib/x.d.ts")] {
        let (_folder, said) =
            rename(&files, &["listen", "hear", "--define-in", one, "--define-line", "1"]);
        assert!(said.contains(&format!("  - {other}:1\n")), "{one}: {said}");
    }
    let (_folder, said) = rename(&files, &["listen", "hear", "--define-in", "lib/x.d.ts"]);
    for place in ["index.d.ts:1", "index.js:1", "use.ts:1", "use.ts:2"] {
        assert!(said.contains(place), "{said}");
    }
    // The variable inside has no other half.
    let (_folder, said) =
        rename(&files, &["listen", "hear", "--define-in", "lib/x.js", "--define-line", "2"]);
    assert!(!said.contains("by hand"), "{said}");
}

#[test]
fn a_rename_lists_uses_in_a_file_with_16_bits_for_each_letter() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    write(root, &[("a.ts", "export const old = 1;\n")]);
    let code = "\u{feff}import { old } from './a';\r\n\r\nold;\r\n";
    let little: Vec<u8> = code.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let big: Vec<u8> = code.encode_utf16().flat_map(u16::to_be_bytes).collect();
    fs::write(root.join("big.ts"), &big).unwrap();
    fs::write(root.join("little.ts"), &little).unwrap();
    let output = codemap(root, &["rename", "old", "fresh", "--yes"]).output().unwrap();
    let said = text(&output);
    let expected = "  - big.ts:1\n  - big.ts:3\n  - little.ts:1\n  - little.ts:3\n";
    assert!(said.contains(expected), "{said}");
    assert_eq!(fs::read(root.join("little.ts")).unwrap(), little);
}

#[test]
fn a_rename_changes_the_right_one_of_two_names() {
    let cases = [
        // An interface and an imported value.
        (
            "import { value as old } from './v.js';\nexport interface old { n: number }\nexport class C implements old { n = old; }\n",
            "import { value as old } from './v.js';\nexport interface fresh { n: number }\nexport class C implements fresh { n = old; }\n",
        ),
        // Defaults in patterns are uses, not keys.
        (
            "const old = 1;\nexport const f = ({ v = old, x: { y = old } }: any, [z = old]: any[]) => v + y + z;\n",
            "const fresh = 1;\nexport const f = ({ v = fresh, x: { y = fresh } }: any, [z = fresh]: any[]) => v + y + z;\n",
        ),
        (
            "export const f = ({ a, ...old }: any) => ({ a, old, ...old });\n",
            "export const f = ({ a, ...fresh }: any) => ({ a, old: fresh, ...fresh });\n",
        ),
        (
            "namespace old { export const enum E { A = 'a' } }\nexport const a: old.E = old.E.A;\n",
            "namespace fresh { export const enum E { A = 'a' } }\nexport const a: fresh.E = fresh.E.A;\n",
        ),
        (
            "export interface old { a?: 1 }\nexport const a: import('./a.js').old = {};\n",
            "export interface fresh { a?: 1 }\nexport const a: import('./a.js').fresh = {};\n",
        ),
        // Members of other objects.
        (
            "export const old = 1;\nexport const o = { x: { old: 2 } };\no.x.old + o.x['old'] + old;\n",
            "export const fresh = 1;\nexport const o = { x: { old: 2 } };\no.x.old + o.x['old'] + fresh;\n",
        ),
        (
            "export const old = 1;\r\n// b\nold;\r\nexport const t = `x\n\ty ${old}\r\n  z`;\n",
            "export const fresh = 1;\r\n// b\nfresh;\r\nexport const t = `x\n\ty ${fresh}\r\n  z`;\n",
        ),
        ("const old = {};\nexport default old;\n", "const fresh = {};\nexport default fresh;\n"),
    ];
    let passed_on = "export { default as old } from './a.js';\n";
    for (code, expected) in cases {
        let files = [("a.ts", code), ("v.ts", "export const value = 1;\n"), ("b.ts", passed_on)];
        let files = if code.contains("default") { &files[..] } else { &files[..2] };
        assert_eq!(compile_new(files), "", "{code}");
        let (folder, said) = rename(files, &["old", "fresh", "--define-in", "a.ts"]);
        assert_eq!(read(folder.path(), "a.ts"), expected, "{said}");
        assert_eq!(compile(folder.path(), files), "", "{code}");
        if code.contains("default") {
            assert_eq!(read(folder.path(), "b.ts"), passed_on);
        }
    }
}

#[test]
fn a_rename_tells_blocks_apart() {
    let code = "const old = 0;
export function f(x: number) {
  if (x) { const old = 1; return old; }
  switch (x) { case 1: let old = 2; return old; }
  for (let old = 3; old < 4; old++) { if (x) { var late = old; } }
  { type old = 5; const a: old = 5; { const old = 6; a + old; } }
  try { x; } catch (old) { throw old; }
  return old + late!;
}
";
    let files = [("a.ts", code)];
    assert_eq!(compile_new(&files), "");
    for (line, kind, changed) in [
        ("1", "const", &[1, 8][..]),
        ("3", "const", &[3]),
        ("4", "let", &[4]),
        ("5", "let", &[5]),
        ("6", "type", &[6]),
        ("7", "param", &[7]),
    ] {
        let at = ["--define-in", "a.ts", "--define-line", line, "--kind", kind];
        let (folder, said) = rename(&files, &[&["old", "fresh"], &at[..]].concat());
        let after = read(folder.path(), "a.ts");
        let lines = (1..).zip(code.split('\n').zip(after.split('\n')));
        let found: Vec<_> =
            lines.filter(|(_, (old, new))| old != new).map(|(line, _)| line).collect();
        assert_eq!(found, changed, "{said}");
        assert_eq!(compile_new(&[("a.ts", &after)]), "", "{after}");
        if kind == "type" {
            assert!(after.contains("const a: fresh = 5; { const old = 6; a + old; }"), "{after}");
        }
    }
}

#[test]
fn a_rename_refuses_what_a_namespace_exports() {
    let rules = "interface Docs {}\ndeclare namespace rules {\n  export type { Docs };\n}\nexport = rules;\n";
    let files = [
        ("rules.d.ts", rules),
        ("a.ts", "import type { Docs } from './rules';\nexport const a: Docs = {};\n"),
    ];
    let (folder, said) = rename(&files, &["Docs", "Papers"]);
    assert!(
        said.contains("rules.d.ts:1 is exported by a namespace, and a.ts:1 imports it."),
        "{said}"
    );
    assert_eq!(read(folder.path(), "rules.d.ts"), rules);
}

#[test]
fn what_stands_beside_an_unused_import_stays() {
    let import = "import { x } from './a.js';\n";
    let around = [
        ("#!/usr/bin/env node\n/*\n * Licence\n */\n", "// about y\nexport const y = 1;\n"),
        (
            "// @ts-check\n/** File */\n",
            "@dec\nexport class A {}\ndeclare function dec(a: any): any;\n",
        ),
    ];
    for (before, after) in around {
        let code = format!("{before}{import}{after}");
        let files = [("a.ts", "export const x = 1;\n"), ("b.ts", &*code)];
        let (folder, said) = apply(&files, "unused-imports", "include_type_only=0");
        assert_eq!(read(folder.path(), "b.ts"), format!("{before}\n{after}"), "{said}");
    }
}

/// The index has none of their files.
#[test]
fn an_edit_in_another_repository_in_the_project_is_refused() {
    let folder = tempfile::tempdir().unwrap();
    let root = folder.path();
    let git = |folder: &Path, args: &[&str]| {
        let author = ["-c", "user.name=a", "-c", "user.email=a@b"];
        let done = Command::new("git").current_dir(folder).args(author).args(args).output();
        assert!(done.unwrap().status.success(), "{args:?}");
    };
    write(root, &[("a.ts", "one();\n"), ("clone/a.ts", "one();\n"), (".gitignore", "/tree/\n")]);
    git(&root.join("clone"), &["init", "-q"]);
    let rows = |path: &str| {
        format!(
            r#"[{{"file_path":"{path}","line_start":1,"before_pattern":"one","after_pattern":"two"}}]"#
        )
    };
    let apply = |path: &str| {
        fs::write(root.join("rows.json"), rows(path)).unwrap();
        text(&codemap(root, &["apply", "--rows", "rows.json", "--yes", "--json"]).output().unwrap())
    };
    // Without a repository around it, the clone is a part of the project.
    apply("clone/a.ts");
    assert_eq!(read(root, "clone/a.ts"), "two();\n");
    fs::write(root.join("clone/a.ts"), "one();\n").unwrap();

    git(root, &["init", "-q"]);
    git(root, &["add", "a.ts", ".gitignore"]);
    git(root, &["commit", "-qm", "one"]);
    git(root, &["worktree", "add", "-q", "tree"]);
    for path in ["clone/a.ts", "tree/a.ts"] {
        let said = apply(path);
        assert!(said.contains("belongs to another worktree or repository"), "{path}: {said}");
        assert_eq!(read(root, path), "one();\n", "{path}");
    }
    apply("a.ts");
    assert_eq!(read(root, "a.ts"), "two();\n");
}
