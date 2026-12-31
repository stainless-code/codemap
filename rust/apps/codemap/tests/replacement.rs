//! `migrate-deprecated` with `replacement_from`, through the program. The
//! compiler says whether it is right.

#![expect(clippy::unwrap_used, reason = "a failure ends the test")]

mod compiled;

use compiled::{Project, text, tsconfig};
use serde_json::Value;

const TIME: (&str, &str) = (
    "src/time.ts",
    "/** @deprecated Use `clock`. */\nexport function now() { return 1; }\nexport const other = 2;\n",
);
const CLOCK: (&str, &str) =
    ("src/lib/clock.ts", "export const clock = () => 1;\nexport const tick = 2;\n");

fn project(files: &[(&str, &str)]) -> Project {
    let project = Project::new(&[&[TIME, CLOCK], files].concat());
    let paths = r#""module": "esnext", "moduleResolution": "bundler", "noUnusedLocals": true, "verbatimModuleSyntax": true, "paths": { "@/*": ["./src/*"] }"#;
    project.write("tsconfig.json", &tsconfig(paths));
    assert_eq!(project.compile(), "", "before");
    project
}

fn args<'a>(params: &'a str, more: &[&'a str]) -> Vec<&'a str> {
    [&["apply", "migrate-deprecated", "--force", "--json", "--params", params], more].concat()
}

/// A project that compiles before and after, and what was left alone.
fn migrate(files: &[(&str, &str)], params: &str) -> (Project, Vec<String>) {
    let project = project(files);
    let answer = project.json(&args(params, &["--yes"]));
    assert!(answer["conflicts"].as_array().is_some_and(Vec::is_empty), "{answer}");
    assert_eq!(project.compile(), "", "after\n{answer}");
    let left = answer["skipped_uses"].as_array().into_iter().flatten().map(|place| {
        let reason = place["reason"].as_str().unwrap_or_default();
        let place = format!("{}:{}", place["file_path"].as_str().unwrap(), place["line_start"]);
        if reason.is_empty() { place } else { format!("{place} {reason}") }
    });
    let left = left.collect();
    (project, left)
}

const PARAMS: &str = "symbol=now,replacement=clock,replacement_from=src/lib/clock.ts";

#[test]
fn every_use_gets_the_import_that_it_needs() {
    let cases = [
        // The whole statement is about the old name.
        (
            "src/a.ts",
            "import { now } from './time';\nnow() + [now].length;\nexport const o = { now };\n",
            "import { clock } from './lib/clock';\nclock() + [clock].length;\nexport const o = { now: clock };\n",
        ),
        // The import has another name too, no `;` and an alias.
        (
            "src/b.ts",
            "import { now as n, other } from \"@/time\"\nn() + other\n",
            "import { other } from \"@/time\"\nimport { clock } from \"@/lib/clock\"\nclock() + other\n",
        ),
        // An import of the module is extended.
        (
            "src/c.ts",
            "import { tick } from './lib/clock';\nimport { now } from './time';\nnow() + tick;\n",
            "import { tick, clock } from './lib/clock';\n\nclock() + tick;\n",
        ),
        (
            "src/d.ts",
            "import {\n  tick,\n} from './lib/clock';\nimport { other, now } from './time';\nnow() + tick + other;\n",
            "import {\n  tick,\n  clock,\n} from './lib/clock';\nimport { other } from './time';\nclock() + tick + other;\n",
        ),
        (
            "src/e.ts",
            "import './lib/clock';\nimport * as time from './time';\ntime.now() + time.other;\n",
            "import { clock } from './lib/clock';\nimport * as time from './time';\nclock() + time.other;\n",
        ),
        (
            "src/f.ts",
            "import * as time from './time';\nimport * as all from './lib/clock';\ntime.now() + all.tick;\n",
            "\nimport * as all from './lib/clock';\nall.clock() + all.tick;\n",
        ),
        (
            "src/g.ts",
            "import * as time from './time';\ntime.now();\n",
            "import { clock } from './lib/clock';\nclock();\n",
        ),
        // The new name is there already.
        (
            "src/h.ts",
            "import { clock as c } from './lib/clock';\nimport { now } from './time';\nnow() + c();\n",
            "import { clock as c } from './lib/clock';\n\nc() + c();\n",
        ),
        (
            "src/deep/i.ts",
            "import type { now } from '../time';\nexport type T = typeof now;\n",
            "import type { clock } from '../lib/clock';\nexport type T = typeof clock;\n",
        ),
        (
            "src/j.ts",
            "import type { tick } from './lib/clock';\nimport { now } from './time';\nnow() as typeof tick;\n",
            "import { type tick, clock } from './lib/clock';\n\nclock() as typeof tick;\n",
        ),
    ];
    let files = cases.map(|(path, before, _)| (path, before));
    let (project, left) = migrate(&files, PARAMS);
    assert_eq!(left, [""; 0]);
    for (path, _, after) in cases {
        assert_eq!(project.read(path), after, "{path}");
    }
    assert_eq!(project.read("src/time.ts"), TIME.1);
}

#[test]
fn a_file_where_the_name_means_something_else_stays_whole() {
    let files = [
        ("src/a.ts", "import { now } from './time';\nconst clock = 1;\nnow() + clock;\n"),
        (
            "src/b.ts",
            "import { now } from './time';\nexport const f = (clock: number) => now() + clock;\n",
        ),
        ("src/c.ts", "import { now } from './time';\nnow();\nexport { now };\n"),
    ];
    let (project, left) = migrate(&files, PARAMS);
    let reason = "clock already means something else there";
    assert_eq!(left[..2], [format!("src/a.ts:3 {reason}"), format!("src/b.ts:2 {reason}")]);
    assert_eq!(project.read("src/a.ts"), files[0].1);
    assert_eq!(project.read("src/b.ts"), files[1].1);
    let c = project.read("src/c.ts");
    assert_eq!(
        c,
        "import { now } from './time';\nimport { clock } from './lib/clock';\nclock();\nexport { now };\n"
    );
}

#[test]
fn the_files_of_both_names_are_handled() {
    let files = [
        (
            "src/time.ts",
            "// License\n\n/** @deprecated Use `clock`. */\nexport function now() { return 1; }\nexport const twice = () => now() * 2;\n",
        ),
        (
            "src/lib/clock.ts",
            "import { now } from '../time';\nexport const clock = () => now();\nexport const later = () => now() + 1;\n",
        ),
        ("src/main.ts", "import { now } from './time';\nnow();\n"),
    ];
    let (project, left) = migrate(&files, PARAMS);
    let time = project.read("src/time.ts");
    assert!(
        time.starts_with("// License\n\nimport { clock } from \"./lib/clock\";\n\n/** @deprecated"),
        "{time}"
    );
    assert!(time.ends_with("export const twice = () => clock() * 2;\n"), "{time}");
    let clock = project.read("src/lib/clock.ts");
    assert!(clock.contains("=> now();") && clock.contains("=> clock() + 1;"), "{clock}");
    assert!(left.contains(&"src/lib/clock.ts:2 clock itself uses it".to_owned()), "{left:?}");
    let cycle = "the new import closes a cycle, because src/lib/clock.ts leads back to this file";
    assert!(left.contains(&format!("src/time.ts:3 {cycle}")), "{left:?}");
}

#[test]
fn a_package_can_have_the_replacement() {
    let files = [
        ("src/a.ts", "import { now } from './time';\nimport { join } from 'lib';\nnow() + join;\n"),
        ("src/b.ts", "import { now } from './time';\nnow();\n"),
        (
            "src/types.d.ts",
            "declare module 'lib' { export const join: number; export const clock: { now(): number }; }\n",
        ),
    ];
    let (project, _) = migrate(&files, "symbol=now,replacement=clock.now,replacement_from=lib");
    assert_eq!(
        project.read("src/a.ts"),
        "\nimport { join, clock } from 'lib';\nclock.now() + join;\n"
    );
    assert_eq!(project.read("src/b.ts"), "import { clock } from 'lib';\nclock.now();\n");
}

#[test]
fn types_are_imported_as_types() {
    let files = [
        (
            "src/old.ts",
            "/** @deprecated */\nexport interface Old { a: 1 }\nexport const value = 1;\n",
        ),
        ("src/new.ts", "export interface New { a: 1 }\nexport const other = 1;\n"),
        (
            "src/a.ts",
            "import { type Old, value } from './old';\nexport const a = (old: Old) => [old, value];\n",
        ),
        (
            "src/b.ts",
            "import { other } from './new';\nimport type { Old } from './old';\nexport const b = (old: Old) => [old, other];\n",
        ),
    ];
    let (project, left) = migrate(&files, "symbol=Old,replacement=New,replacement_from=src/new.ts");
    assert_eq!(left, [""; 0]);
    assert_eq!(
        project.read("src/a.ts"),
        "import { value } from './old';\nimport type { New } from './new';\nexport const a = (old: New) => [old, value];\n"
    );
    assert_eq!(
        project.read("src/b.ts"),
        "import { other, type New } from './new';\n\nexport const b = (old: New) => [old, other];\n"
    );
}

#[test]
fn says_what_can_not_be() {
    let project = project(&[("src/a.ts", "import { now } from './time';\nnow();\n")]);
    let before = project.files();
    for (from, name, why) in [
        ("src/lib/clock.ts", "nope", "src/lib/clock.ts doesn't export \"nope\"."),
        ("src/gone.ts", "clock", "replacement_from \"src/gone.ts\" is neither"),
        (
            "./src/x",
            "clock",
            "replacement_from \"./src/x\" is neither a file of the index nor a package that this project uses.",
        ),
    ] {
        let params = format!("symbol=now,replacement={name},replacement_from={from}");
        let said = text(&project.run(&args(&params, &["--yes"])));
        assert!(said.contains(&why.replace('"', "\\\"")), "{said}");
    }
    assert_eq!(project.files(), before);
    let params = format!("{PARAMS},in_file=src/a.ts");
    let rows =
        project.json(&["query", "--json", "--recipe", "migrate-deprecated", "--params", &params]);
    let rows: &Vec<Value> = rows.as_array().unwrap();
    let texts: Vec<_> = rows.iter().map(|row| row["after_pattern"].as_str().unwrap()).collect();
    assert_eq!(texts, ["clock", "clock", "'./lib/clock'"]);
}
