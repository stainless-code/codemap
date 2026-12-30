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

    let output = codemap(root, &["apply", "steps", "--until-empty", "--yes"]).output().unwrap();

    let text = text(&output);
    assert!(text.contains("loop finished (3 passes, terminated_by=empty)"), "{text}");
    assert_eq!(read(root, "a.ts"), "export const three = 1;\n");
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
    let tsc = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../node_modules/.bin/tsc");
    if !tsc.exists() || cfg!(windows) {
        return String::new();
    }
    let options = "--noEmit --strict --allowJs --checkJs --target esnext --module nodenext";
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
