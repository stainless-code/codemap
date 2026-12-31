//! `affected` for tests that need a change only for its types.

use serde_json::{Value, json};

use crate::repository::Project;

const TEST: &str = "test(\"runs\", () => {});\n";

/// `src/a.ts` with a type, an interface and a class, and tests that import `code`.
fn project(tests: &[(&str, &str)]) -> Project {
    let code = "export type Name = string;\nexport interface Shape { name: Name }\nexport class Box {}\nexport const size = 1;\n";
    let mut files = vec![("src/a.ts".to_owned(), code.to_owned())];
    files.extend(tests.iter().map(|(path, code)| {
        let test = if path.starts_with("test/") { TEST } else { "" };
        ((*path).to_owned(), format!("{code}\n{test}"))
    }));
    let files: Vec<(&str, &str)> = files.iter().map(|(path, text)| (&**path, &**text)).collect();
    Project::new(&files)
}

fn ask(project: &Project, args: &[&str]) -> Value {
    let args = [&["affected", "src/a.ts", "--json", "--with-summary"], args].concat();
    serde_json::from_str(&project.codemap(&args).out).unwrap()
}

#[test]
fn an_import_of_types_runs_nothing() {
    for (code, is_only_types) in [
        ("import type { Box } from \"../src/a\";", true),
        ("import { type Name } from \"../src/a\";", true),
        ("import { Name, Shape } from \"../src/a\";", true),
        ("let shape: import(\"../src/a\").Shape;", true),
        ("import { Box } from \"../src/a\"; let box: Box;", false),
        // Whoever sees only this file writes `Shape` into the program.
        ("import { Shape } from \"../src/a\"; @use() class A { constructor(a: Shape) {} }", false),
        ("import type { Shape } from \"../src/a\"; @use() class A { a: Shape }", true),
        ("import { Name, size } from \"../src/a\";", false),
        ("import \"../src/a\"; import type { Name } from \"../src/a\";", false),
        ("import type { Name } from \"../src/a\"; await import(\"../src/a\");", false),
        // Nor can it know what it passes on.
        ("export { Name } from \"../src/a\";", false),
        ("import { Name } from \"../src/a\"; export { Name };", false),
        ("export type { Name } from \"../src/a\";", true),
    ] {
        let project = project(&[("test/a.test.ts", code)]);
        let found = ask(&project, &[]);
        let expected = usize::from(!is_only_types);
        assert_eq!(found["matches"].as_array().unwrap().len(), expected, "{code}");
        assert_eq!(found["summary"]["only_types"], json!(is_only_types.then_some(1)), "{code}");
        assert_eq!(found["summary"]["terminated_by"], "exhausted", "{code}");
        // The same without the whole index.
        let state = project.around().join("empty");
        let small = ask(&project, &["--state-dir", state.to_str().unwrap()]);
        assert_eq!(small["matches"], found["matches"], "{code}");
        assert_eq!(small["answer"], found["answer"], "{code}");
    }
}

#[test]
fn one_step_only_for_types_is_enough() {
    let project = project(&[
        ("src/b.ts", "import type { Name } from \"./a\"; export const b: Name = \"\";"),
        ("test/b.test.ts", "import { b } from \"../src/b\"; b;"),
        ("test/a.test.ts", "import { size } from \"../src/a\"; size;"),
    ]);
    let found = ask(&project, &[]);
    assert_eq!(found["matches"][0]["test_path"], "test/a.test.ts");
    assert_eq!(found["matches"][1], Value::Null);
    let answer = found["answer"].as_str().unwrap();
    let expected = "1 more test file needs the change only for its types, `with_types` lists them.";
    assert!(answer.contains(expected), "{answer}");

    let found = ask(&project, &["--with-types"]);
    assert_eq!(found["matches"][1]["test_path"], "test/b.test.ts");
    assert_eq!(found["matches"][1]["only_types"], true);
}

#[test]
fn a_link_that_no_import_states_always_counts() {
    let project = Project::new(&[
        ("package.json", "{ \"dependencies\": { \"react-native\": \"1\" } }"),
        ("src/menu.ts", "export const menu = 1;\n"),
        ("src/menu.ios.ts", "export const menu = 2;\n"),
        ("test/menu.test.ts", "import { menu } from \"../src/menu\";\ntest(\"it\", () => menu);\n"),
    ]);
    assert_eq!(project.affected(&["src/menu.ios.ts"]), ["test/menu.test.ts"]);
}

#[test]
fn a_test_of_types_needs_them() {
    let project = project(&[(
        "test/a.test-d.ts",
        "import type { Name } from \"../src/a\"; assertType<Name>(\"\");",
    )]);
    assert_eq!(ask(&project, &[])["matches"][0]["test_path"], "test/a.test-d.ts");
}

#[test]
fn a_project_can_keep_its_imports() {
    let project = project(&[("test/a.test.ts", "import { Name } from \"../src/a\";")]);
    assert_eq!(ask(&project, &[])["matches"], json!([]));
    let setting = "{ \"compilerOptions\": { \"verbatimModuleSyntax\": true } }";
    project.write(&[("tsconfig.json", setting)]);
    assert_eq!(ask(&project, &[])["matches"][0]["test_path"], "test/a.test.ts");
}
